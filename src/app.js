/**
 * Road Companion PWA — Main Application Controller
 * Offline-first hands-free driving assistant for Mozambique (initial corridor: Maxixe, Inhambane Province).
 */

import {
  RoadEngine,
  DEFAULT_SETTINGS,
  POI_CATEGORY_LABELS,
  POI_CATEGORY_LABELS_PT,
  CAUTION_LABELS_PT,
  isPortugueseLang,
  formatEtaSpeech,
} from './road-engine.js';
import { VEHICLE_CATEGORIES, resolveVehicleCategory, migrateSettings } from './speed-policy.js';
import { AtlasManager } from './atlas-loader.js';
import { CompanionStorage, buildGpxExport, isQuotaError } from './storage.js';
import { SpeechController } from './speech.js';
import { TrafficManager } from './traffic.js';
import { CorridorDownloader, MOZAMBIQUE_PRESETS } from './downloader.js';
import { localizePack, formatKmPt, formatDistancePt } from './locale-pt.js';
import { buildSimulationTracks, TrackSimulator } from './simulator.js';

const BUNDLED_PACK_URL = './data/mozambique-en1-maxixe.json';
const BLUEPRINT_URL = './data/mozambique-speed-blueprint-v3.json';
const EVIDENCE_URL = './data/evidence/road-evidence.json';
const GPS_TIMEOUT_MS = 15000; // No fix for this long while driving: the road position is no longer known
const $ = id => document.getElementById(id);

function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return 'desconhecido';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDurationMin(totalMin) {
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

const PLACE_TYPES_PT = { city: 'Cidade', town: 'Vila', village: 'Aldeia' };

function cardinalFromBearing(deg) {
  if (deg == null || !Number.isFinite(deg)) return '';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  return dirs[Math.round(deg / 45) % 8];
}

class RoadCompanionApp {
  constructor() {
    this.storage = new CompanionStorage();
    this.settings = { ...DEFAULT_SETTINGS };
    this.engine = new RoadEngine({ settings: this.settings });
    this.speech = new SpeechController({
      language: this.settings.language,
      onVoicesChange: diag => this.renderVoiceDiagnostics(diag),
    });
    this.traffic = new TrafficManager({
      storage: this.storage,
      onUpdate: state => this.renderTraffic(state),
      onNewIncidents: (items, state) => this.handleNewTrafficIncidents(items, state),
    });
    this.downloader = new CorridorDownloader(this.storage);
    this.simulator = new TrackSimulator({
      onFix: fix => this.handlePositionFix(fix),
      onStateChange: st => this.renderSimBanner(st),
    });

    this.atlas = new AtlasManager({ store: this.storage, onChange: index => this.engine.setAtlas(index) });
    this.atlasAbort = null;
    this.lastFixAt = 0;
    this.gpsWatchdog = null;
    this.activePack = null;
    this.blueprint = null;
    this.watchId = null;
    this.currentTrip = null;
    this.lastSnapshot = null;
    this.wakeLockSentinel = null;
    this.swRegistration = null;
    this.offlineCheckTimer = null;
    this.trafficTicker = null;
    this.lastTrafficRefreshAt = 0;
    this.lastTrafficQueryKm = null;
  }

  async init() {
    this.bindUI();
    this.updateConnectivityUI();

    window.addEventListener('online', () => {
      this.updateConnectivityUI();
      this.traffic.refresh(true);
    });
    window.addEventListener('offline', () => {
      this.updateConnectivityUI();
      this.renderTraffic(this.traffic.getState(Date.now(), false));
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.isTripActive() && this.settings.wakeLockEnabled) {
        this.acquireWakeLock();
      }
    });

    // Open IndexedDB & restore settings
    try {
      await this.storage.open();
      const storedSettings = await this.storage.getKV('settings', null);
      if (storedSettings) {
        const savedSettings = migrateSettings(storedSettings);
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...savedSettings,
          vehicleCategory: resolveVehicleCategory(savedSettings.vehicleCategory || savedSettings.vehicleClass).id,
          poiCategories: {
            ...DEFAULT_SETTINGS.poiCategories,
            ...(savedSettings.poiCategories || {}),
          },
        };
        await this.saveSettings();
      }
    } catch (err) {
      this.showBanner('Aviso de armazenamento', `IndexedDB indisponível (${err.message}). Os dados ficam só em memória.`);
    }

    this.applySettingsToSystems();
    this.syncSettingsForm();

    // Load or seed bundled EN1 corridor pack & Mozambique V3.0 georeferenced speed inventory
    await Promise.all([this.ensureBaselinePack(), this.loadBlueprint(), this.loadEvidence(), this.atlas.init()]);
    this.renderAtlasStatus();
    await this.traffic.init();
    if (this.traffic.isConfigured() && navigator.onLine) {
      this.traffic.refresh(true, { pack: this.engine.pack, destination: this.engine.destination });
      this.lastTrafficRefreshAt = Date.now();
    }

    // Load recent persisted alert log
    try {
      const savedAlerts = await this.storage.listAlerts(25);
      this.renderAlertLog(savedAlerts);
    } catch {
      // Ignore if DB unavailable
    }

    // Register Service Worker & verify offline readiness
    await this.registerServiceWorker();
    await this.verifyOfflineReadiness();
    await this.refreshHistoryStats();
    this.renderVoiceDiagnostics(this.speech.getDiagnostics());
    this.renderSimTracks();

    // Periodically re-evaluate traffic staleness timestamps (every 30s) and rolling refresh when driving
    this.trafficTicker = setInterval(() => {
      const now = Date.now();
      this.renderTraffic(this.traffic.getState(now));
      const refreshMs = Math.max(1, Number(this.settings.trafficRefreshMinutes || 3)) * 60000;
      if (
        this.isTripActive() &&
        this.traffic.isConfigured() &&
        navigator.onLine &&
        now - this.lastTrafficRefreshAt >= refreshMs
      ) {
        this.lastTrafficRefreshAt = now;
        this.traffic.refresh(true);
      }
    }, 30000);
  }

  bindUI() {
    // Primary driving controls
    $('startStopBtn').addEventListener('click', () => {
      if (this.watchId !== null) {
        this.stopLiveTrip();
      } else {
        this.startLiveTrip();
      }
    });

    $('muteBtn').addEventListener('click', () => {
      this.settings.muted = !this.settings.muted;
      this.speech.configure({ muted: this.settings.muted });
      this.saveSettings();
      this.updateMuteButton();
    });

    $('speakStatusBtn').addEventListener('click', () => this.speakCurrentStatus());

    $('wakeLockBtn').addEventListener('click', () => {
      if (this.wakeLockSentinel) {
        this.releaseWakeLock();
      } else {
        this.acquireWakeLock(true);
      }
    });

    $('bannerDismissBtn').addEventListener('click', () => {
      $('alertBanner').hidden = true;
    });

    $('stopSimBtn').addEventListener('click', () => {
      this.simulator.stop(false);
    });

    $('clearAlertsBtn').addEventListener('click', async () => {
      try {
        await this.storage.clearAlerts();
      } catch {
        // Ignore
      }
      this.renderAlertLog([]);
    });

    // Modal open / close & backdrop dismiss
    document.querySelectorAll('[data-open-dialog]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const dialog = $(btn.dataset.openDialog);
        if (!dialog) return;
        if (dialog.id === 'dataDialog') {
          await this.verifyOfflineReadiness();
          await this.renderPacksList();
          this.renderBlueprintViewer();
        } else if (dialog.id === 'voiceDialog') {
          this.renderVoiceDiagnostics(this.speech.getDiagnostics());
        } else if (dialog.id === 'simDialog') {
          this.renderSimTracks();
        } else if (dialog.id === 'privacyDialog') {
          await this.refreshHistoryStats();
        }
        dialog.showModal();
      });
    });

    document.querySelectorAll('dialog.modal').forEach(dialog => {
      dialog.querySelectorAll('[data-close-dialog]').forEach(btn => {
        btn.addEventListener('click', () => dialog.close());
      });
      // Close when tapping backdrop outside dialog box
      dialog.addEventListener('click', e => {
        if (e.target === dialog) dialog.close();
      });
    });

    // Offline Data dialog controls
    $('requestPersistBtn').addEventListener('click', async () => {
      const res = await this.storage.requestPersistentStorage();
      if (!res.supported) {
        this.showBanner('Armazenamento persistente', 'Este navegador não permite armazenamento persistente.');
      } else if (res.granted) {
        this.showBanner('Armazenamento persistente activo', 'O navegador vai conservar os dados offline.');
      } else {
        this.showBanner('Armazenamento persistente', 'O navegador não garantiu a conservação dos dados. Instale a aplicação no ecrã principal para melhorar.');
      }
      await this.verifyOfflineReadiness();
    });

    $('recheckOfflineBtn').addEventListener('click', () => this.verifyOfflineReadiness());

    $('storageLimitInput').addEventListener('change', e => {
      this.settings.storageLimitMb = Math.max(5, Math.min(250, Number(e.target.value) || 50));
      this.saveSettings();
    });

    $('downloadCorridorBtn').addEventListener('click', () => this.startCorridorDownload());
    $('cancelDownloadBtn').addEventListener('click', () => this.downloader.cancel());
    $('atlasInstallBtn').addEventListener('click', () => this.installAtlas());
    $('atlasCancelBtn').addEventListener('click', () => this.atlasAbort?.abort());
    $('atlasRemoveBtn').addEventListener('click', async () => {
      await this.atlas.remove();
      this.renderAtlasStatus();
    });
    $('blueprintViewSelect').addEventListener('change', () => this.renderBlueprintViewer());

    // Voice & Alerts controls
    $('langSelect').addEventListener('change', e => {
      this.settings.language = e.target.value;
      this.settings.voiceURI = '';
      this.applySettingsToSystems();
      this.saveSettings();
      this.renderVoiceDiagnostics(this.speech.getDiagnostics());
    });

    $('vehicleCategorySelect').addEventListener('change', e => {
      this.settings.vehicleCategory = resolveVehicleCategory(e.target.value).id;
      this.applySettingsToSystems();
      this.saveSettings();
      this.renderSpeedLimitCard();
    });

    $('voiceSelect').addEventListener('change', e => {
      this.settings.voiceURI = e.target.value;
      this.applySettingsToSystems();
      this.saveSettings();
      this.renderVoiceDiagnostics(this.speech.getDiagnostics());
    });

    $('volumeRange').addEventListener('input', e => {
      this.settings.volume = Number(e.target.value);
      $('volumeValueText').textContent = `${Math.round(this.settings.volume * 100)}%`;
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('rateRange').addEventListener('input', e => {
      this.settings.rate = Number(e.target.value);
      $('rateValueText').textContent = `${this.settings.rate.toFixed(2)}×`;
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('testSpeechBtn').addEventListener('click', () => {
      const res = this.speech.testOfflineSpeech();
      $('voiceDiagText').textContent = res.message;
    });

    const toggleBindings = [
      ['togNoviceDriver', 'noviceDriver'],
      ['togEarlySpeed', 'earlySpeedWarning'],
      ['togCautionZones', 'cautionZoneAlerts'],
      ['togSpeedLimit', 'speedLimitAlerts'],
      ['togSpeeding', 'speedingAlerts'],
      ['togTrafficAlerts', 'trafficAlerts'],
      ['togTrafficFlow', 'trafficFlowAlerts'],
      ['togSettlements', 'settlementAlerts'],
      ['togVillages', 'includeVillages'],
      ['togBeachResorts', 'beachResortAlerts'],
      ['togPois', 'poiAlerts'],
      ['togWakeLock', 'wakeLockEnabled'],
    ];
    for (const [elId, key] of toggleBindings) {
      $(elId).addEventListener('change', e => {
        this.settings[key] = Boolean(e.target.checked);
        this.applySettingsToSystems();
        this.saveSettings();
        if (key === 'noviceDriver') {
          this.renderSpeedLimitCard();
        }
      });
    }

    $('alertsSelectAllBtn').addEventListener('click', () => {
      Object.assign(this.settings, {
        earlySpeedWarning: true,
        speedLimitAlerts: true,
        speedingAlerts: true,
        cautionZoneAlerts: true,
        trafficAlerts: true,
        trafficFlowAlerts: true,
        settlementAlerts: true,
        includeVillages: true,
        beachResortAlerts: true,
        poiAlerts: true,
        poiCategories: { fuel: true, hospital: true, repair: true, rest_stop: true, restaurant: true },
      });
      this.applySettingsToSystems();
      this.syncSettingsForm();
      this.saveSettings();
    });

    $('alertsEssentialBtn').addEventListener('click', () => {
      Object.assign(this.settings, {
        earlySpeedWarning: true,
        speedLimitAlerts: true,
        speedingAlerts: true,
        cautionZoneAlerts: true,
        trafficAlerts: true,
        trafficFlowAlerts: true,
        settlementAlerts: true,
        includeVillages: false,
        beachResortAlerts: true,
        poiAlerts: true,
        poiCategories: { fuel: true, hospital: true, repair: true, rest_stop: false, restaurant: false },
      });
      this.applySettingsToSystems();
      this.syncSettingsForm();
      this.saveSettings();
    });

    $('earlyWarnMetersInput').addEventListener('change', e => {
      this.settings.earlyWarningMeters = Math.max(350, Math.min(1500, Number(e.target.value) || 800));
      this.applySettingsToSystems();
      this.saveSettings();
    });

    const catBindings = [
      ['catFuel', 'fuel'],
      ['catHospital', 'hospital'],
      ['catRepair', 'repair'],
      ['catRest', 'rest_stop'],
      ['catRestaurant', 'restaurant'],
    ];
    for (const [elId, cat] of catBindings) {
      $(elId).addEventListener('change', e => {
        this.settings.poiCategories[cat] = Boolean(e.target.checked);
        this.applySettingsToSystems();
        this.saveSettings();
      });
    }

    $('speedingTolInput').addEventListener('change', e => {
      this.settings.speedingToleranceKmh = Math.max(0, Math.min(20, Number(e.target.value) || 0));
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('maxAccInput').addEventListener('change', e => {
      this.settings.maxAccuracyMeters = Math.max(15, Math.min(150, Number(e.target.value) || 50));
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('themeSelect').addEventListener('change', e => {
      this.settings.theme = e.target.value;
      this.applyTheme();
      this.saveSettings();
    });

    $('trafficProviderSelect').addEventListener('change', e => {
      this.settings.trafficProvider = e.target.value;
      this.updateTrafficProviderFields();
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('trafficApiKeyInput').addEventListener('change', e => {
      this.settings.trafficApiKey = e.target.value.trim();
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('trafficUrlInput').addEventListener('change', e => {
      this.settings.trafficFeedUrl = e.target.value.trim();
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('trafficStaleInput').addEventListener('change', e => {
      this.settings.trafficStaleMinutes = Math.max(1, Math.min(120, Number(e.target.value) || 15));
      this.applySettingsToSystems();
      this.saveSettings();
    });

    $('refreshTrafficBtn').addEventListener('click', () => {
      this.lastTrafficRefreshAt = Date.now();
      this.traffic.refresh(navigator.onLine, {
        position: this.lastSnapshot?.position || null,
        routeMatch: this.lastSnapshot?.routeMatch || null,
        pack: this.engine.pack,
        destination: this.engine.destination,
      });
    });

    $('trafficQuickActionBtn').addEventListener('click', () => {
      if (this.traffic.isConfigured()) {
        this.lastTrafficRefreshAt = Date.now();
        this.traffic.refresh(navigator.onLine);
      } else {
        this.renderVoiceDiagnostics(this.speech.getDiagnostics());
        $('voiceDialog').showModal();
      }
    });

    $('enrichTomTomSpeedBtn').addEventListener('click', () => this.enrichSpeedLimitsWithTomTom());

    // Simulator extra acceptance test buttons
    $('simLiveTrafficBtn').addEventListener('click', async () => {
      // Inject located EN1 incidents: 2 ahead along the route + 1 passed behind (which must be filtered out!)
      const pack = this.engine.pack;
      let refKm = this.lastSnapshot?.routeMatch?.onRoute ? this.lastSnapshot.routeMatch.routeKm : 350;
      const pointAtKm = km => {
        if (!pack?.routePoints?.length) return [-24.47, 35.02];
        const idx = pack.cumDistKm.findIndex(d => d >= km);
        return pack.routePoints[idx >= 0 ? idx : pack.routePoints.length - 1];
      };
      // Ensure we have a position on EN1 if none yet
      if (!this.lastSnapshot) {
        const [lat, lon] = pointAtKm(refKm);
        await this.handlePositionFix({
          lat, lon, accuracy: 9, speedMps: 80 / 3.6, headingDeg: 40, timestamp: Date.now(), simulated: true, note: 'Posição de teste na EN1',
        });
        refKm = this.lastSnapshot?.routeMatch?.routeKm ?? refKm;
      }
      const [aheadNearLat, aheadNearLon] = pointAtKm(refKm + 4.5);
      const [aheadFarLat, aheadFarLon] = pointAtKm(refKm + 16.0);
      const [behindLat, behindLon] = pointAtKm(Math.max(0, refKm - 6.0));

      await this.traffic.setManualReport(
        {
          incidents: [
            {
              id: `sim-behind-${Date.now()}`,
              title: 'Incidente já ultrapassado (não deve aparecer)',
              road: 'EN1',
              severity: 'minor',
              lat: behindLat,
              lon: behindLon,
              reportedAt: new Date().toISOString(),
            },
            {
              id: `sim-ahead-1-${Date.now()}`,
              title: 'Obras na ponte, circulação alternada',
              road: 'EN1',
              severity: 'major',
              delayMinutes: 11,
              lat: aheadNearLat,
              lon: aheadNearLon,
              reportedAt: new Date().toISOString(),
            },
            {
              id: `sim-ahead-2-${Date.now()}`,
              title: 'Camião avariado a ocupar parte da faixa',
              road: 'EN1',
              severity: 'moderate',
              delayMinutes: 5,
              lat: aheadFarLat,
              lon: aheadFarLon,
              reportedAt: new Date().toISOString(),
            },
          ],
          flow: {
            provider: 'Fluxo simulado',
            currentSpeedKmh: 34,
            freeFlowSpeedKmh: 80,
            confidence: 0.85,
            roadClosure: false,
            congested: true,
            probeAheadKm: 3.0,
          },
        },
        'Trânsito simulado (EN1)',
      );
      $('simDialog').close();
    });

    $('simStaleTrafficBtn').addEventListener('click', async () => {
      const twentyFiveMinAgo = Date.now() - 25 * 60 * 1000;
      await this.traffic.setManualReport(
        {
          incidents: [
            {
              id: 'sim-stale-1',
              title: 'Trânsito lento junto à ponte de Xai-Xai',
              road: 'EN1',
              severity: 'minor',
              reportedAt: new Date(twentyFiveMinAgo).toISOString(),
            },
          ],
        },
        'Trânsito simulado',
        twentyFiveMinAgo,
      );
      $('simDialog').close();
    });

    $('simQuotaFailBtn').addEventListener('click', async () => {
      try {
        const huge = { id: 'quota-test', data: 'x'.repeat(200000) };
        await this.storage.saveCorridorPack(huge, 0.05);
      } catch (err) {
        this.showBanner(
          'Limite de armazenamento tratado',
          `${err.message} O GPS e os dados guardados não foram afectados.`,
        );
        $('simDialog').close();
      }
    });

    // Privacy & Export buttons
    $('exportJsonBtn').addEventListener('click', () => this.exportHistory('json'));
    $('exportGpxBtn').addEventListener('click', () => this.exportHistory('gpx'));
    $('deleteHistoryBtn').addEventListener('click', async () => {
      if (!confirm('Eliminar definitivamente todas as posições GPS e viagens guardadas neste dispositivo?')) return;
      await this.storage.clearGpsHistory();
      await this.refreshHistoryStats();
      this.showBanner('Histórico eliminado', 'As posições GPS e as viagens foram removidas deste dispositivo.');
    });
  }

  updateTrafficProviderFields() {
    const p = this.settings.trafficProvider || 'none';
    $('trafficApiKeyWrap').hidden = p !== 'tomtom' && p !== 'here';
    $('trafficUrlWrap').hidden = p !== 'custom';
    $('enrichTomTomSpeedBtn').hidden = p !== 'tomtom';
    $('trafficQuickActionBtn').textContent = this.traffic.isConfigured() ? 'Actualizar' : 'Configurar';
  }

  applyTheme() {
    const root = document.documentElement;
    if (this.settings.theme === 'light' || this.settings.theme === 'dark') {
      root.setAttribute('data-theme', this.settings.theme);
    } else {
      root.removeAttribute('data-theme');
    }
  }

  applySettingsToSystems() {
    this.applyTheme();
    this.engine.updateSettings(this.settings);
    this.speech.configure({
      language: this.settings.language,
      voiceURI: this.settings.voiceURI,
      volume: this.settings.volume,
      rate: this.settings.rate,
      muted: this.settings.muted,
    });
    this.traffic.configure({
      provider: this.settings.trafficProvider,
      apiKey: this.settings.trafficApiKey,
      feedUrl: this.settings.trafficFeedUrl,
      staleMinutes: this.settings.trafficStaleMinutes,
      language: this.settings.language,
      flowAlertsEnabled: this.settings.trafficFlowAlerts,
    });
    this.updateTrafficProviderFields();
    this.updateMuteButton();
  }

  syncSettingsForm() {
    $('langSelect').value = this.settings.language;
    $('vehicleCategorySelect').value = resolveVehicleCategory(this.settings.vehicleCategory || this.settings.vehicleClass).id;
    $('togNoviceDriver').checked = Boolean(this.settings.noviceDriver);
    $('volumeRange').value = String(this.settings.volume);
    $('volumeValueText').textContent = `${Math.round(this.settings.volume * 100)}%`;
    $('rateRange').value = String(this.settings.rate);
    $('rateValueText').textContent = `${Number(this.settings.rate).toFixed(2)}×`;
    $('togEarlySpeed').checked = Boolean(this.settings.earlySpeedWarning);
    $('earlyWarnMetersInput').value = String(this.settings.earlyWarningMeters || 800);
    $('togCautionZones').checked = Boolean(this.settings.cautionZoneAlerts);
    $('togSpeedLimit').checked = Boolean(this.settings.speedLimitAlerts);
    $('togSpeeding').checked = Boolean(this.settings.speedingAlerts);
    $('speedingTolInput').value = String(this.settings.speedingToleranceKmh);
    $('togTrafficAlerts').checked = Boolean(this.settings.trafficAlerts);
    $('togTrafficFlow').checked = Boolean(this.settings.trafficFlowAlerts);
    $('togSettlements').checked = Boolean(this.settings.settlementAlerts);
    $('togVillages').checked = Boolean(this.settings.includeVillages);
    $('togBeachResorts').checked = Boolean(this.settings.beachResortAlerts);
    $('togPois').checked = Boolean(this.settings.poiAlerts);
    $('catFuel').checked = Boolean(this.settings.poiCategories.fuel);
    $('catHospital').checked = Boolean(this.settings.poiCategories.hospital);
    $('catRepair').checked = Boolean(this.settings.poiCategories.repair);
    $('catRest').checked = Boolean(this.settings.poiCategories.rest_stop);
    $('catRestaurant').checked = Boolean(this.settings.poiCategories.restaurant);
    $('themeSelect').value = this.settings.theme;
    $('maxAccInput').value = String(this.settings.maxAccuracyMeters);
    $('togWakeLock').checked = Boolean(this.settings.wakeLockEnabled);
    $('storageLimitInput').value = String(this.settings.storageLimitMb);
    $('trafficProviderSelect').value = this.settings.trafficProvider || 'none';
    $('trafficApiKeyInput').value = this.settings.trafficApiKey || '';
    $('trafficUrlInput').value = this.settings.trafficFeedUrl || '';
    $('trafficStaleInput').value = String(this.settings.trafficStaleMinutes || 15);
    this.updateTrafficProviderFields();
  }

  async saveSettings() {
    try {
      await this.storage.setKV('settings', this.settings);
    } catch {
      // Non-fatal
    }
  }

  async loadBlueprint() {
    try {
      const res = await fetch(BLUEPRINT_URL);
      if (res.ok) {
        this.blueprint = await res.json();
        this.engine.setBlueprint(this.blueprint);
      }
    } catch {
      // Non-fatal when offline before cache warm
    }
    this.renderSpeedLimitCard();
    this.renderBlueprintViewer();
  }

  /** Reviewed sign records shipped with the app. An empty or unreadable file simply means no verified signs. */
  async loadEvidence() {
    try {
      const res = await fetch(EVIDENCE_URL);
      const data = res.ok ? await res.json() : null;
      if (data?.schemaVersion === 1) this.engine.setEvidence(data.evidence);
    } catch {
      // No verified signs
    }
  }

  renderAtlasStatus() {
    const st = this.atlas.status();
    $('atlasStatusText').textContent = !st.installed
      ? 'Atlas V4 não instalado: a posição na estrada usa os dados anteriores.'
      : `Atlas ${st.version} · ${st.regionName} · ${st.storedChunks}/${st.totalChunks} blocos (${formatBytes(st.bytes)})` +
        `${st.complete ? '' : ' · cobertura parcial'} · ${st.verifiedSigns} placas verificadas · origem ${st.sourceSha256.slice(0, 8)}`;
    $('atlasErrorText').textContent = st.error ?? '';
    $('atlasErrorText').hidden = !st.error;
    $('atlasRemoveBtn').hidden = !st.installed;
  }

  async installAtlas() {
    if (this.isTripActive()) {
      this.showBanner('Viagem em curso', 'Descarregue o atlas com o carro parado e a viagem terminada.');
      return;
    }
    const txt = $('atlasProgressText');
    this.atlasAbort = new AbortController();
    $('atlasInstallBtn').disabled = true;
    $('atlasCancelBtn').hidden = false;
    txt.hidden = false;
    txt.textContent = 'A preparar…';
    try {
      const st = await this.atlas.install($('atlasRegionSelect').value, {
        signal: this.atlasAbort.signal,
        limitMb: this.settings.storageLimitMb,
        onProgress: p => { txt.textContent = `${p.percent}% · ${formatBytes(p.doneBytes)} de ${formatBytes(p.totalBytes)}`; },
      });
      txt.textContent = `Guardado e verificado: ${formatBytes(st.bytes)}.`;
    } catch (err) {
      txt.textContent = err.name === 'AbortError'
        ? 'Cancelado. Os blocos já guardados são aproveitados na próxima vez.'
        : `Não instalado: ${err.message}. ${this.atlas.status().installed ? 'A versão anterior continua activa.' : ''}`;
    } finally {
      $('atlasInstallBtn').disabled = false;
      $('atlasCancelBtn').hidden = true;
      this.atlasAbort = null;
      this.renderAtlasStatus();
    }
  }

  /**
   * Speed limit card. Shows a number only for a verified sign (see speed-policy.js).
   * It is never left empty: without proof it says so, and any map value goes in the detail line below.
   */
  renderSpeedLimitCard(snap = this.lastSnapshot) {
    const ctx = snap?.speedContext ?? this.engine.resolveWithoutPosition();
    const proven = ctx.numericRoadLimitVoiceAllowed;
    const poorGps = ctx.matchStatus === 'poor_gps';
    const overPosted = snap?.speeding === 'posted';

    $('speedLimitSign').dataset.state = overPosted ? 'speeding' : proven ? 'mapped' : 'unknown';
    $('speedLimitValue').textContent = proven ? String(ctx.postedLimitKmh) : '—';
    $('speedLimitTag').textContent = overPosted ? 'ABRANDE' : proven ? 'KM/H' : 'SEM PROVA';
    $('limitCaption').textContent = snap?.speeding === 'ceiling'
      ? 'Acima do máximo legal da sua categoria'
      : proven
        ? 'Limite sinalizado e verificado'
        : poorGps
          ? 'GPS fraco · siga os sinais'
          : ctx.evidenceStatus === 'conflict'
            ? 'Provas em conflito · siga os sinais'
            : 'Limite não confirmado · siga os sinais';
    const ref = $('limitReference');
    ref.hidden = proven || ctx.osmReferenceKmh == null;
    ref.textContent = ref.hidden ? '' : `${ctx.referenceSource} · não confirmado: ${ctx.osmReferenceKmh} km/h`;
  }

  renderBlueprintViewer() {
    const thead = $('blueprintTableHead');
    const tbody = $('blueprintZonesBody');
    const summaryEl = $('blueprintSummaryText');
    const histEl = $('blueprintHistNote');
    if (!thead || !tbody || !summaryEl || !histEl) return;

    if (!this.blueprint?.corridor_n1_n5?.length) {
      summaryEl.textContent = 'O inventário de limites V3.0 ainda não foi carregado.';
      tbody.innerHTML = '';
      histEl.hidden = true;
      return;
    }

    const s = this.blueprint.summary;
    summaryEl.textContent =
      `${this.blueprint.title} · V${this.blueprint.version} (${this.blueprint.date}) · ` +
      `Nacional: ${s.nationalExtract.total} segmentos (${s.nationalExtract.numeric} numéricos / ${s.nationalExtract.nonNumeric} sem valor) · ` +
      `Corredor N1/N5 (${s.priorityCorridorN1N5.approxKm} km): ${s.priorityCorridorN1N5.total} troços (${s.priorityCorridorN1N5.numeric} com valor OSM, ${s.officialValidatedCount} validados no terreno).`;

    const view = $('blueprintViewSelect')?.value || 'corridor';
    const setHeaders = cols => {
      thead.innerHTML = '';
      const tr = document.createElement('tr');
      for (const c of cols) {
        const th = document.createElement('th');
        th.textContent = c;
        tr.appendChild(th);
      }
      thead.appendChild(tr);
    };
    const addRow = cells => {
      const tr = document.createElement('tr');
      for (const c of cells) {
        const td = document.createElement('td');
        if (c && typeof c === 'object' && c.pill) {
          const span = document.createElement('span');
          span.className = 'blueprint-status-pill';
          span.textContent = c.pill;
          td.appendChild(span);
        } else {
          td.textContent = String(c ?? '—');
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    };

    tbody.innerHTML = '';
    if (view === 'corridor') {
      setHeaders(['#', 'Via / OSM Way', 'Sentido', 'km/h OSM', 'Zona próxima*']);
      for (const seg of this.blueprint.corridor_n1_n5) {
        addRow([
          seg.seq,
          `${seg.road_id} · ${seg.osm_way_id}`,
          seg.direction,
          seg.osm_maxspeed_kmh != null ? { pill: `${seg.osm_maxspeed_kmh} (por validar)` } : '—',
          seg.nearby_zone || '—',
        ]);
      }
    } else if (view === 'national') {
      setHeaders(['Ref OSM', 'Total de troços', 'Numéricos', 'Sem valor', 'Valores OSM (km/h)']);
      for (const r of this.blueprint.national_coverage || []) {
        addRow([
          r.ref,
          r.total_ways,
          r.numeric_ways,
          r.non_numeric_ways,
          r.osm_values_kmh?.length ? r.osm_values_kmh.join(', ') : '—',
        ]);
      }
    } else if (view === 'examples') {
      setHeaders(['Via', 'OSM Way', 'Início (lat, lon)', 'F / B (km/h)', 'Estado']);
      for (const ex of this.blueprint.national_examples || []) {
        addRow([
          ex.road_id,
          ex.osm_way_id,
          `${ex.start[0].toFixed(4)}, ${ex.start[1].toFixed(4)}`,
          `${ex.forward_kmh ?? '—'} / ${ex.backward_kmh ?? '—'}`,
          { pill: 'Por validar' },
        ]);
      }
    } else {
      setHeaders(['Categoria do veículo (Art. 33)', 'Dentro', 'Fora', 'Observação']);
      for (const cat of this.blueprint.legalFramework?.vehicleCategories || VEHICLE_CATEGORIES) {
        addRow([
          cat.labelPt,
          `${cat.insideKmh} km/h`,
          `${cat.outsideKmh} km/h`,
          'Máximo geral (não atribuir auto a GPS)',
        ]);
      }
    }

    const hist = this.blueprint.historicalRestrictions?.[0];
    if (hist) {
      histEl.textContent =
        `Restrição oficial histórica (${hist.zone_name}): ${hist.reported_limit_kmh} km/h (${hist.source}). ${hist.note}`;
      histEl.hidden = false;
    } else {
      histEl.hidden = true;
    }
  }

  async ensureBaselinePack() {
    let packs = [];
    try {
      packs = await this.storage.listCorridorPacks();
    } catch {
      packs = [];
    }

    const activePackId = await this.storage.getKV('activePackId', null).catch(() => null);
    let chosen = packs.find(p => p.id === activePackId) || packs[0] || null;

    // Seed or auto-upgrade bundled v1.0.0/v1.1.0 baseline pack to v1.2.0 (preserving TomTom +tt enrichment)
    const isBundledId =
      chosen && (chosen.id === 'mozambique-en1-maxixe-v1' || chosen.id === 'mozambique-en1-maputo-maxixe-v1');
    const needsSeedOrUpgrade =
      !chosen || (isBundledId && (chosen.version === '1.0.0' || chosen.version === '1.1.0'));

    if (needsSeedOrUpgrade) {
      try {
        const res = await fetch(BUNDLED_PACK_URL);
        if (res.ok) {
          const bundled = await res.json();
          try {
            chosen = await this.storage.saveCorridorPack(bundled, this.settings.storageLimitMb);
            await this.storage.setKV('activePackId', chosen.id);
          } catch {
            chosen = bundled;
          }
        }
      } catch (err) {
        if (!chosen) {
          this.showBanner('Faltam dados offline', `Não foi possível carregar o corredor EN1 (${err.message}).`);
        }
      }
    }

    if (chosen) {
      this.setActivePack(chosen);
    }
  }

  setActivePack(rawPack) {
    const pack = localizePack(rawPack);
    this.activePack = pack;
    this.engine.setPack(pack);
    $('corridorSubtitle').textContent = pack ? `${pack.name} · v${pack.version}` : 'Sem dados offline';
    if (pack?.destination?.name) {
      $('destName').textContent = pack.destination.name;
    }
    if (pack?.attribution) {
      $('footerAttribution').textContent = pack.attribution;
    }
  }

  async registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      this.swRegistration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      await navigator.serviceWorker.ready;
    } catch (err) {
      console.warn('Service worker registration failed:', err);
    }
  }

  async verifyOfflineReadiness() {
    const swSupported = 'serviceWorker' in navigator;
    const swActive = Boolean(navigator.serviceWorker?.controller || this.swRegistration?.active);

    let shellReady = false;
    let shellSummary = 'service worker ainda inactivo (recarregue uma vez)';

    const worker = navigator.serviceWorker?.controller || this.swRegistration?.active;
    if (worker) {
      try {
        const reply = await new Promise((resolve, reject) => {
          const ch = new MessageChannel();
          const timer = setTimeout(() => reject(new Error('timeout')), 2500);
          ch.port1.onmessage = e => {
            clearTimeout(timer);
            resolve(e.data);
          };
          worker.postMessage({ type: 'CHECK_OFFLINE_CACHE' }, [ch.port2]);
        });
        shellReady = Boolean(reply?.ready);
        shellSummary = reply?.ready
          ? `${reply.cachedCount}/${reply.totalExpected} ficheiros guardados (${reply.cacheVersion})`
          : `faltam ${reply?.missing?.length ?? '?'} ficheiros`;
      } catch {
        shellSummary = 'sem resposta; recarregue com Internet';
      }
    }

    const storageStatus = await this.storage.getStorageStatus().catch(() => ({
      packsCount: this.activePack ? 1 : 0,
      packsBytes: 0,
      persisted: null,
      persistSupported: false,
      usageBytes: null,
      quotaBytes: null,
    }));

    const dbReady = Boolean(this.activePack && storageStatus.packsCount > 0);
    const voiceDiag = this.speech.getDiagnostics();

    $('chkSw').textContent = `${swActive ? '✓' : '…'} Service Worker: ${swSupported ? (swActive ? 'activo' : 'a registar (recarregue uma vez)') : 'não suportado'}`;
    $('chkShell').textContent = `${shellReady ? '✓' : '…'} Aplicação guardada: ${shellSummary}`;
    $('chkDb').textContent = `${dbReady ? '✓' : '✗'} Corredor offline: ${dbReady ? `${this.activePack.name} (${formatBytes(storageStatus.packsBytes)})` : 'nenhum'}`;
    $('chkPersist').textContent = `${storageStatus.persisted ? '✓' : '○'} Armazenamento persistente: ${storageStatus.persisted === true ? 'concedido' : storageStatus.persistSupported ? 'não concedido' : 'não suportado'}`;
    $('chkVoice').textContent = `${voiceDiag.localVoiceCount > 0 ? '✓' : '○'} Vozes offline: ${voiceDiag.localVoiceCount} locais / ${voiceDiag.totalVoices} no total`;

    const usageStr = storageStatus.usageBytes != null
      ? `Usados ${formatBytes(storageStatus.usageBytes)} de ${formatBytes(storageStatus.quotaBytes)} · Corredores: ${formatBytes(storageStatus.packsBytes)} (limite ${this.settings.storageLimitMb} MB)`
      : `Corredores: ${formatBytes(storageStatus.packsBytes)} (limite ${this.settings.storageLimitMb} MB)`;
    $('storageQuotaText').textContent = usageStr;

    const pill = $('offlineReadyPill');
    if (shellReady && dbReady) {
      pill.textContent = 'Pronto offline';
      pill.dataset.state = 'ok';
    } else if (dbReady) {
      pill.textContent = 'Dados guardados';
      pill.dataset.state = 'warn';
    } else {
      pill.textContent = 'Falta configurar';
      pill.dataset.state = 'warn';
    }
  }

  updateConnectivityUI() {
    const online = navigator.onLine;
    const pill = $('connPill');
    pill.textContent = online ? 'Online' : 'Offline';
    pill.dataset.state = online ? 'online' : 'offline';
  }

  updateMuteButton() {
    const btn = $('muteBtn');
    btn.textContent = this.settings.muted ? 'Voz desligada' : 'Voz ligada';
    btn.setAttribute('aria-pressed', String(this.settings.muted));
  }

  isTripActive() {
    return this.watchId !== null || this.simulator.running;
  }

  async acquireWakeLock(userInitiated = false) {
    if (!('wakeLock' in navigator)) {
      if (userInitiated) {
        this.showBanner('Ecrã sempre ligado indisponível', 'Este navegador não permite manter o ecrã ligado. Ajuste as definições do telemóvel.');
      }
      this.updateWakeLockUI();
      return;
    }
    try {
      this.wakeLockSentinel = await navigator.wakeLock.request('screen');
      this.wakeLockSentinel.addEventListener('release', () => {
        this.wakeLockSentinel = null;
        this.updateWakeLockUI();
      });
      this.updateWakeLockUI();
    } catch (err) {
      this.wakeLockSentinel = null;
      this.updateWakeLockUI();
      if (userInitiated) {
        this.showBanner('Ecrã sempre ligado recusado', `Não foi possível manter o ecrã ligado (${err.message}).`);
      }
    }
  }

  async releaseWakeLock() {
    if (this.wakeLockSentinel) {
      try {
        await this.wakeLockSentinel.release();
      } catch {
        // Ignore
      }
      this.wakeLockSentinel = null;
    }
    this.updateWakeLockUI();
  }

  updateWakeLockUI() {
    const btn = $('wakeLockBtn');
    const active = Boolean(this.wakeLockSentinel);
    btn.textContent = active ? 'Ecrã fixo: sim' : 'Ecrã fixo: não';
    btn.setAttribute('aria-pressed', String(active));
  }

  startLiveTrip() {
    if (!('geolocation' in navigator)) {
      this.showBanner('GPS indisponível', 'Este navegador não suporta geolocalização.');
      this.speech.enqueue({ text: isPortugueseLang(this.settings.language) ? 'GPS indisponível neste navegador.' : 'GPS is unavailable in this browser.', priority: 1, dedupKey: 'no-gps' });
      return;
    }

    if (window.isSecureContext === false) {
      this.showBanner('HTTPS necessário', 'O GPS do navegador exige uma ligação HTTPS (ou localhost).');
      return;
    }

    this.simulator.stop(false);
    this.engine.resetTripState();
    this.lastFixAt = Date.now();
    clearInterval(this.gpsWatchdog);
    this.gpsWatchdog = setInterval(() => {
      if (Date.now() - this.lastFixAt > GPS_TIMEOUT_MS) this.loseLocation();
    }, 5000);

    this.currentTrip = {
      id: `trip-${Date.now()}`,
      startedAt: Date.now(),
      endedAt: null,
      destinationName: this.engine.destination?.name || 'Maxixe, Inhambane',
      fixCount: 0,
      maxSpeedKmh: 0,
    };

    const btn = $('startStopBtn');
    btn.dataset.running = 'true';
    $('startStopLabel').textContent = 'Terminar viagem';
    $('tripStatusText').textContent = 'A pedir acesso à localização…';

    if (this.settings.wakeLockEnabled) {
      this.acquireWakeLock(false);
    }

    this.watchId = navigator.geolocation.watchPosition(
      pos => {
        const { latitude, longitude, accuracy, speed, heading } = pos.coords;
        if (pos.timestamp && Date.now() - pos.timestamp > GPS_TIMEOUT_MS) return; // Old cached position
        this.lastFixAt = Date.now();
        this.handlePositionFix({
          lat: latitude,
          lon: longitude,
          accuracy,
          speedMps: speed,
          headingDeg: heading,
          timestamp: pos.timestamp || Date.now(),
          simulated: false,
        });
      },
      err => this.handleGeolocationError(err),
      {
        enableHighAccuracy: true,
        maximumAge: 2500,
        timeout: 15000,
      },
    );

    const isPt = isPortugueseLang(this.settings.language);
    this.speech.enqueue({
      text: isPt
        ? `Viagem iniciada. Os sinais de trânsito têm sempre prioridade.`
        : `Trip started. Road signs always take precedence.`,
      priority: 2,
      dedupKey: `trip-start-${this.currentTrip.id}`,
      force: true,
    });
  }

  stopLiveTrip() {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    clearInterval(this.gpsWatchdog);
    this.loseLocation();
    this.releaseWakeLock();

    if (this.currentTrip) {
      this.currentTrip.endedAt = Date.now();
      this.storage.saveTrip(this.currentTrip).catch(() => {});
      this.currentTrip = null;
    }

    const btn = $('startStopBtn');
    btn.dataset.running = 'false';
    $('startStopLabel').textContent = 'Iniciar viagem';
    $('tripStatusText').textContent = 'Viagem terminada';
    $('gpsAccPill').textContent = 'GPS desligado';
    $('gpsAccPill').dataset.state = 'idle';
    const isPt = isPortugueseLang(this.settings.language);
    this.speech.enqueue({
      text: isPt ? 'Viagem terminada.' : 'Trip stopped.',
      priority: 2,
      dedupKey: `trip-stop-${Date.now()}`,
      force: true,
    });
  }

  /** The position is no longer known: withdraw any limit from the card and from the voice queue. */
  loseLocation() {
    const speedContext = this.engine.invalidateLocation();
    if (this.lastSnapshot) this.lastSnapshot = { ...this.lastSnapshot, speedContext, speeding: null };
    this.speech.retractEvidence([]);
    this.renderSpeedLimitCard();
  }

  handleGeolocationError(err) {
    this.loseLocation();
    let title = 'Erro de GPS';
    let msg = err.message || 'Não foi possível obter a localização.';

    if (err.code === 1) {
      // PERMISSION_DENIED
      title = 'Acesso à localização recusado';
      msg = 'Autorize a localização para este site nas definições do navegador e toque de novo em Iniciar viagem. Pode sempre testar em Simular.';
      this.stopLiveTrip();
    } else if (err.code === 2) {
      title = 'Sem sinal de GPS';
      msg = 'À espera de satélites. Confirme que a localização do telemóvel está ligada e que há céu aberto.';
    } else if (err.code === 3) {
      title = 'GPS sem resposta';
      msg = 'Ainda à procura de posição. A viagem continua activa e actualiza quando o sinal melhorar.';
    }

    $('tripStatusText').textContent = title;
    $('gpsAccPill').textContent = err.code === 1 ? 'GPS recusado' : 'Sem posição';
    $('gpsAccPill').dataset.state = 'warn';
    this.showBanner(title, msg);
  }

  async handlePositionFix(fix) {
    this.atlas.ensureAround(fix.lat, fix.lon, this.lastSnapshot?.speedContext.direction).then(() => {
      if (this.atlas.error) this.renderAtlasStatus();
    });
    const snap = this.engine.processFix(fix);
    this.speech.retractEvidence([snap.speedContext.evidenceId, snap.verifiedReduction?.evidenceId]);
    if (!snap.position) return; // Unusable first fix
    this.lastSnapshot = snap;
    this.renderTelemetry(snap, fix);

    // Keep TrafficManager updated with vehicle position & route progress so distances ahead update live
    this.traffic.updateContext({
      position: snap.position,
      routeMatch: snap.routeMatch,
      pack: this.engine.pack,
      destination: this.engine.destination,
    });
    this.renderTraffic(this.traffic.getState());

    // Non-blocking rolling live traffic refresh on first fix or after moving >= 15 km along EN1
    if (!fix.simulated && this.traffic.isConfigured() && navigator.onLine) {
      const now = Date.now();
      const refreshMs = Math.max(1, Number(this.settings.trafficRefreshMinutes || 3)) * 60000;
      const currKm = snap.routeMatch?.onRoute ? snap.routeMatch.routeKm : null;
      const movedFar =
        currKm != null && (this.lastTrafficQueryKm == null || Math.abs(currKm - this.lastTrafficQueryKm) >= 15);
      if (this.lastTrafficRefreshAt === 0 || now - this.lastTrafficRefreshAt >= refreshMs || movedFar) {
        this.lastTrafficRefreshAt = now;
        this.lastTrafficQueryKm = currKm;
        this.traffic.refresh(true);
      }
    }

    // Record live (non-simulated) fixes locally to IndexedDB without blocking UI
    if (!fix.simulated && this.currentTrip) {
      this.currentTrip.destinationName = this.engine.destination?.name || this.currentTrip.destinationName;
      this.currentTrip.fixCount++;
      if (snap.position.speedKmh != null && snap.position.speedKmh > this.currentTrip.maxSpeedKmh) {
        this.currentTrip.maxSpeedKmh = snap.position.speedKmh;
      }
      this.storage
        .addGpsFix({
          tripId: this.currentTrip.id,
          timestamp: snap.position.timestamp,
          lat: snap.position.lat,
          lon: snap.position.lon,
          accuracy: snap.position.accuracy,
          speedKmh: snap.position.speedKmh,
          speedSource: snap.position.speedSource,
          headingDeg: snap.position.headingDeg,
          postedLimitKmh: snap.speedContext.postedLimitKmh,
        })
        .catch(err => {
          if (isQuotaError(err)) {
            this.showBanner('Armazenamento cheio', 'Não foi possível guardar o histórico GPS. Exporte ou elimine registos antigos quando estiver parado; a viagem continua.');
          }
        });
    }

    // Dispatch new alerts to speech queue & persistent alert log
    for (const alert of snap.alerts) {
      this.speech.enqueue({
        text: alert.text,
        priority: alert.priority,
        dedupKey: alert.dedupKey,
        evidenceId: alert.evidenceId,
      });
      this.storage.addAlert(alert).catch(() => {});
      this.prependAlertRow(alert);
    }
  }

  renderTelemetry(snap, rawFix) {
    const {
      position,
      gpsQuality,
      matchedRoadName,
      upcomingSpeedChange,
      upcomingSettlement,
      upcomingCaution,
    } = snap;

    // Speed
    $('speedValue').textContent = position.speedKmh != null ? String(position.speedKmh) : '--';
    $('tripStatusText').textContent = rawFix.simulated
      ? (rawFix.note || 'GPS simulado')
      : 'GPS em directo';
    $('speedSourceText').textContent =
      position.speedSource === 'gps'
        ? 'velocidade GPS'
        : position.speedSource === 'derived'
          ? 'calculada pelas posições'
          : 'velocidade indisponível';

    // GPS Accuracy pill
    const accPill = $('gpsAccPill');
    const accText = position.accuracy != null ? `±${Math.round(position.accuracy)}m` : '±?m';
    accPill.textContent = gpsQuality === 'poor' ? `GPS fraco ${accText}` : `GPS ${accText}`;
    accPill.dataset.state = gpsQuality === 'poor' ? 'poor' : 'good';

    // Coordinates & road
    const dir = cardinalFromBearing(position.headingDeg);
    $('coordsText').textContent = `${position.lat.toFixed(5)}, ${position.lon.toFixed(5)}${dir ? ` · ${dir}` : ''}`;
    $('roadNameText').textContent = matchedRoadName
      ? `Estrada: ${matchedRoadName}`
      : snap.routeMatch?.onRoute
        ? `Na rota (km ${snap.routeMatch.routeKm.toFixed(1).replace('.', ',')})`
        : 'Fora da rota guardada';

    this.renderSpeedLimitCard(snap);

    // Early Warning Lookahead Strip (calm advance notice with estimated minutes before speed drops, towns, cautions, or beach turnoffs)
    const earlyStrip = $('earlyWarningStrip');
    const nextBeach = snap.nextBeachEntrance;
    const eta = km => formatEtaSpeech(km, position.speedKmh, true);
    let early = null;
    if (snap.verifiedReduction) {
      const { valueKmh, distanceAheadM } = snap.verifiedReduction;
      early = [`↓ ${valueKmh} km/h`, `Limite sinalizado de ${valueKmh} km/h a ${formatDistancePt(distanceAheadM, distanceAheadM / 1000)}.`];
    } else if (upcomingSpeedChange) {
      const where = `${formatDistancePt(upcomingSpeedChange.distanceAheadMeters, upcomingSpeedChange.distanceAheadKm)} (${eta(upcomingSpeedChange.distanceAheadKm)})`;
      early = [
        'À FRENTE',
        `Possível redução de velocidade a ${where}. Respeite a sinalização.`,
      ];
    } else if (upcomingCaution) {
      const where = `${formatDistancePt(upcomingCaution.distanceAheadMeters, upcomingCaution.distanceAheadKm)} (${eta(upcomingCaution.distanceAheadKm)})`;
      const label = CAUTION_LABELS_PT[upcomingCaution.zone.type] || upcomingCaution.zone.label;
      early = ['ATENÇÃO', `${label} a ${where}. Abrande se necessário.`];
    } else if (upcomingSettlement) {
      const where = `${formatDistancePt(upcomingSettlement.edgeAheadMeters, upcomingSettlement.edgeAheadKm)} (${eta(upcomingSettlement.edgeAheadKm)})`;
      early = [
        'LOCALIDADE',
        `${upcomingSettlement.settlement.name} a ${where}. Reduza se necessário e respeite a sinalização.`,
      ];
    } else if (this.settings.beachResortAlerts && nextBeach && nextBeach.distanceAheadKm <= 2.5) {
      const where = `${formatDistancePt(nextBeach.distanceAheadMeters, nextBeach.distanceAheadKm)} (${eta(nextBeach.distanceAheadKm)})`;
      early = ['PRAIA', `${nextBeach.name} a ${where}${nextBeach.junctionHint ? ` · ${nextBeach.junctionHint}` : ''}.`];
    }
    if (early) {
      [$('earlyWarningBadge').textContent, $('earlyWarningText').textContent] = early;
    }
    earlyStrip.hidden = !early;

    // Settlement & Next Beach / Resort Entrance
    const settle = snap.currentSettlement || snap.nearestSettlement;
    if (settle) {
      $('settlementName').textContent = settle.name;
      $('settlementBadge').textContent = settle.inside ? 'Dentro' : formatKmPt(settle.distanceKm);
      $('settlementBadge').dataset.tone = settle.inside ? 'ok' : 'neutral';
      const kind = PLACE_TYPES_PT[settle.placeType] || 'Localidade';
      $('settlementDetail').textContent = settle.inside
        ? `${kind}${settle.district ? ` · ${settle.district}` : ''}`
        : `${kind} mais próxima, a ${formatKmPt(settle.distanceKm)}`;
    } else {
      $('settlementName').textContent = 'Sem localidade por perto';
      $('settlementBadge').textContent = 'Sem dados';
      $('settlementDetail').textContent = 'Descarregue um corredor que cubra esta zona.';
    }

    const beachEl = $('beachEntranceLine');
    if (nextBeach && this.settings.beachResortAlerts) {
      beachEl.textContent = `Próxima praia: ${nextBeach.shortName || nextBeach.name} (${formatKmPt(nextBeach.distanceAheadKm)} · ${eta(nextBeach.distanceAheadKm)}${nextBeach.junctionHint ? ` · ${nextBeach.junctionHint}` : ''})`;
      beachEl.hidden = false;
    } else {
      beachEl.hidden = true;
    }

    // Next Service Ahead
    const nextSvc = snap.nextService;
    const moreList = $('moreServicesList');
    moreList.innerHTML = '';

    if (nextSvc) {
      const catLabel = POI_CATEGORY_LABELS_PT[nextSvc.category] || 'Serviço';
      $('serviceCatBadge').textContent = `${catLabel} · ${formatKmPt(nextSvc.distanceAheadKm)}`;
      $('serviceCatBadge').dataset.tone = nextSvc.category === 'fuel' || nextSvc.category === 'hospital' ? 'ok' : 'neutral';
      $('serviceName').textContent = nextSvc.name;

      // Opening hours come from OpenStreetMap (editable by anyone): only ever insert them as text
      const hours = document.createElement('span');
      hours.className = 'hours-pill';
      hours.dataset.verified = String(Boolean(nextSvc.openingHoursVerified));
      hours.textContent = nextSvc.openingHoursVerified
        ? `Horário: ${nextSvc.openingHours}`
        : 'Horário por confirmar';
      const basisNote = nextSvc.distanceBasis === 'route' ? 'à frente na rota' : 'à frente (estimativa)';
      $('serviceDetail').replaceChildren(
        `${formatKmPt(nextSvc.distanceAheadKm)} (${eta(nextSvc.distanceAheadKm)}) ${basisNote} `,
        hours,
      );

      for (const extra of snap.nextServices.slice(1, 3)) {
        const li = document.createElement('li');
        li.className = 'mini-service-item';
        const left = document.createElement('span');
        left.textContent = `${POI_CATEGORY_LABELS_PT[extra.category] || extra.category}: ${extra.name}`;
        const right = document.createElement('span');
        right.textContent = `${formatKmPt(extra.distanceAheadKm)} · ${extra.openingHoursVerified ? extra.openingHours : 'horário por confirmar'}`;
        li.append(left, right);
        moreList.appendChild(li);
      }
    } else {
      $('serviceCatBadge').textContent = 'Indisponível';
      $('serviceCatBadge').dataset.tone = 'warn';
      $('serviceName').textContent = 'Sem serviços à frente';
      $('serviceDetail').textContent = snap.servicesDisclosure || 'Sem dados de serviços à frente.';
    }

    // Destination & ETA (explicitly labeled as estimate)
    const dest = snap.destinationEstimate;
    if (dest?.available) {
      $('destName').textContent = dest.destinationName;
      const etaTime = new Date(dest.etaIso).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
      $('etaBasisBadge').textContent = dest.reliableRoute ? 'Pela rota' : 'Linha recta';
      $('etaBasisBadge').dataset.tone = dest.reliableRoute ? 'ok' : 'warn';
      $('destEtaLine').textContent = dest.reliableRoute
        ? `Faltam cerca de ${formatKmPt(dest.remainingKm)} · ${formatDurationMin(dest.etaMinutes)} (chegada às ${etaTime})`
        : `Fora da rota: cerca de ${formatKmPt(dest.straightKm)} em linha recta (${formatDurationMin(dest.etaMinutes)}, estimativa grosseira)`;
    }
  }

  renderTraffic(state) {
    const badge = $('trafficStatusBadge');
    badge.textContent = state.badge;
    badge.dataset.tone =
      state.isLive && !state.flow?.congested && !state.flow?.roadClosure
        ? 'ok'
        : state.status === 'unconfigured'
          ? 'neutral'
          : 'warn';
    $('trafficSummary').textContent = state.summary;

    const list = $('trafficItemsList');
    list.innerHTML = '';
    if (state.items && state.items.length > 0) {
      list.hidden = false;
      for (const item of state.items.slice(0, 5)) {
        const li = document.createElement('li');
        li.className = 'incident-item';
        const aheadTag =
          item.distanceAheadKm != null
            ? `A ${formatKmPt(item.distanceAheadKm)}${item.positionBasis === 'route-ahead' ? ' na rota' : ''} · `
            : '';
        const delayTag = item.delayMinutes ? ` (+${item.delayMinutes} min)` : '';
        const road = item.road ? `[${item.road}] ` : '';
        const statusPrefix = state.isLive ? '' : '(Guardado, por confirmar) ';
        li.textContent = `${statusPrefix}${aheadTag}${road}${item.title}${delayTag}`;
        list.appendChild(li);
      }
    } else {
      list.hidden = true;
    }
  }

  handleNewTrafficIncidents(items, state) {
    if (!this.settings.trafficAlerts || !items.length) return;
    const isPt = isPortugueseLang(this.settings.language);
    const top = items[0];
    const currentSpeedKmh = this.lastSnapshot?.position?.speedKmh ?? null;
    const prefix = isPt
      ? (state.isLive ? 'Trânsito à frente' : 'Registo de trânsito guardado')
      : (state.isLive ? 'Live traffic ahead' : 'Cached traffic report');
    const etaPart = top.distanceAheadKm != null && top.distanceAheadKm > 0
      ? `, ${formatEtaSpeech(top.distanceAheadKm, currentSpeedKmh, isPt)}`
      : '';
    const distPart = top.distanceAheadKm != null
      ? (isPt
          ? ` a ${String(top.distanceAheadKm).replace('.', ',')} quilómetros${etaPart}`
          : ` in ${top.distanceAheadKm} kilometres${etaPart}`)
      : '';
    const delayPart = top.delayMinutes
      ? (isPt ? `, atraso de cerca de ${top.delayMinutes} minutos` : `, delay about ${top.delayMinutes} minutes`)
      : '';
    const alert = {
      id: `al-traffic-${Date.now()}`,
      category: 'traffic',
      priority: 1,
      dedupKey: `traffic:${top.id}`,
      shortLabel: `${prefix}${distPart}: ${top.title}${top.delayMinutes ? ` (+${top.delayMinutes}m)` : ''}`,
      text: `${prefix}${distPart}: ${top.title}${delayPart}.`,
      timestamp: Date.now(),
    };
    this.speech.enqueue(alert);
    this.storage.addAlert(alert).catch(() => {});
    this.prependAlertRow(alert);
  }

  async enrichSpeedLimitsWithTomTom() {
    if (!this.activePack) {
      this.showBanner('Sem corredor', 'Carregue ou descarregue primeiro um corredor.');
      return;
    }
    const apiKey = ($('trafficApiKeyInput').value || this.settings.trafficApiKey || '').trim();
    if (!apiKey) {
      this.showBanner('Falta a chave TomTom', 'Cole acima a sua chave gratuita (developer.tomtom.com) e toque de novo.');
      return;
    }
    this.settings.trafficApiKey = apiKey;
    await this.saveSettings();

    const wrap = $('enrichProgressWrap');
    const bar = $('enrichProgressBar');
    const txt = $('enrichProgressText');
    const btn = $('enrichTomTomSpeedBtn');
    wrap.hidden = false;
    btn.disabled = true;

    try {
      const updated = await this.downloader.enrichSpeedLimitsWithTomTom({
        pack: this.activePack,
        apiKey,
        storageLimitMb: this.settings.storageLimitMb,
        onProgress: p => {
          bar.value = p.percent;
          txt.textContent = p.message;
        },
      });
      this.setActivePack(updated);
      await this.verifyOfflineReadiness();
      this.renderSimTracks();
    } catch (err) {
      txt.textContent = `Actualização interrompida: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  speakCurrentStatus() {
    const isPt = isPortugueseLang(this.settings.language);
    if (!this.lastSnapshot) {
      this.speech.enqueue({
        text: isPt
          ? 'Ainda sem posição GPS. Toque em Iniciar Viagem ou execute uma simulação estacionado.'
          : 'No GPS position yet. Tap Start Trip or run a parked simulation.',
        priority: 1,
        dedupKey: `status-${Date.now()}`,
        force: true,
      });
      return;
    }
    const s = this.lastSnapshot;
    const speedKmh = s.position.speedKmh;
    const parts = [];
    if (speedKmh != null) {
      parts.push(isPt
        ? `Velocidade ${speedKmh} quilómetros por hora.`
        : `Speed ${speedKmh} kilometres per hour.`);
    }
    const { numericRoadLimitVoiceAllowed, postedLimitKmh, evidenceId } = s.speedContext;
    parts.push(numericRoadLimitVoiceAllowed
      ? (isPt ? `Limite sinalizado: ${postedLimitKmh} quilómetros por hora.` : `Posted limit: ${postedLimitKmh} kilometres per hour.`)
      : (isPt ? 'Limite não confirmado.' : 'Speed limit not confirmed.'));
    parts.push(isPt ? 'Respeite a sinalização.' : 'Follow road signs.');
    if (s.currentSettlement) {
      parts.push(isPt ? `Dentro de ${s.currentSettlement.name}.` : `Inside ${s.currentSettlement.name}.`);
    } else if (s.nearestSettlement) {
      const townEta = formatEtaSpeech(s.nearestSettlement.distanceKm, speedKmh, isPt);
      parts.push(isPt
        ? `Localidade mais próxima: ${s.nearestSettlement.name}, a ${String(s.nearestSettlement.distanceKm).replace('.', ',')} quilómetros, ${townEta}.`
        : `Nearest town ${s.nearestSettlement.name}, ${s.nearestSettlement.distanceKm} kilometres, ${townEta}.`);
    }
    if (s.nextBeachEntrance && this.settings.beachResortAlerts) {
      const beachEta = formatEtaSpeech(s.nextBeachEntrance.distanceAheadKm, speedKmh, isPt);
      parts.push(isPt
        ? `Próxima entrada de praia: ${s.nextBeachEntrance.shortName || s.nextBeachEntrance.name}, a ${String(s.nextBeachEntrance.distanceAheadKm).replace('.', ',')} quilómetros, ${beachEta}.`
        : `Next beach entrance: ${s.nextBeachEntrance.shortName || s.nextBeachEntrance.name}, ${s.nextBeachEntrance.distanceAheadKm} kilometres ahead, ${beachEta}.`);
    }
    if (s.nextService) {
      const cat = isPt
        ? (POI_CATEGORY_LABELS_PT[s.nextService.category] || 'Serviço')
        : (POI_CATEGORY_LABELS[s.nextService.category] || 'Service');
      const svcEta = formatEtaSpeech(s.nextService.distanceAheadKm, speedKmh, isPt);
      parts.push(isPt
        ? `Próximo serviço, ${cat}: ${s.nextService.name}, a ${String(s.nextService.distanceAheadKm).replace('.', ',')} quilómetros, ${svcEta}.`
        : `Next ${cat.toLowerCase()}: ${s.nextService.name}, ${s.nextService.distanceAheadKm} kilometres ahead, ${svcEta}.`);
    }
    if (s.destinationEstimate?.available) {
      const destEtaMin = s.destinationEstimate.etaMinutes;
      const destEtaPhrase = isPt
        ? (destEtaMin < 60
            ? `cerca de ${destEtaMin} minutos`
            : `cerca de ${Math.floor(destEtaMin / 60)} horas e ${destEtaMin % 60} minutos`)
        : (destEtaMin < 60
            ? `about ${destEtaMin} minutes`
            : `about ${Math.floor(destEtaMin / 60)} hours and ${destEtaMin % 60} minutes`);
      parts.push(isPt
        ? `Estimativa de ${String(s.destinationEstimate.remainingKm).replace('.', ',')} quilómetros, ${destEtaPhrase}, até ${s.destinationEstimate.destinationName}.`
        : `Estimated ${s.destinationEstimate.remainingKm} kilometres, ${destEtaPhrase}, to ${s.destinationEstimate.destinationName}.`);
    }
    this.speech.enqueue({
      text: parts.join(' '),
      priority: 1,
      dedupKey: `status-${Date.now()}`,
      evidenceId,
      force: true,
    });
  }

  renderAlertLog(alerts) {
    const list = $('alertLogList');
    list.innerHTML = '';
    if (!alerts || !alerts.length) {
      list.innerHTML = '<li class="alert-empty">Ainda sem avisos. Inicie uma viagem ou uma simulação.</li>';
      return;
    }
    for (const a of alerts.slice(0, 15)) {
      list.appendChild(this._createAlertRow(a));
    }
  }

  prependAlertRow(alert) {
    const list = $('alertLogList');
    const empty = list.querySelector('.alert-empty');
    if (empty) empty.remove();
    list.prepend(this._createAlertRow(alert));
    while (list.children.length > 18) {
      list.lastElementChild.remove();
    }
  }

  _createAlertRow(alert) {
    const CAT_TAGS = {
      speed_limit: 'Limite',
      speeding: 'Excesso',
      early_speed: 'À frente',
      caution: 'Atenção',
      traffic: 'Trânsito',
      settlement: 'Localidade',
      beach_resort: 'Praia',
      poi: 'Serviço',
      direction: 'Sentido',
    };
    const li = document.createElement('li');
    li.className = 'alert-row';
    li.dataset.priority = String(alert.priority ?? 3);
    const left = document.createElement('span');
    const tagText = CAT_TAGS[alert.category] || 'Aviso';
    const tag = document.createElement('span');
    tag.className = 'alert-cat-tag';
    tag.textContent = tagText;
    left.append(tag, document.createTextNode(alert.shortLabel || alert.text));
    const time = document.createElement('span');
    time.className = 'alert-time';
    time.textContent = formatTime(alert.timestamp || Date.now());
    li.append(left, time);
    return li;
  }

  showBanner(title, message) {
    $('bannerTitle').textContent = title;
    $('bannerText').textContent = message;
    $('alertBanner').hidden = false;
  }

  renderVoiceDiagnostics(diag) {
    if (!diag.supported) {
      $('voiceDiagText').textContent = 'Este navegador não suporta voz.';
      return;
    }
    $('voiceDiagText').textContent =
      `Voz activa: ${diag.activeVoiceName} (${diag.activeVoiceLang}) · ` +
      (diag.activeVoiceLocal === true
        ? 'funciona offline'
        : diag.activeVoiceLocal === false
          ? 'precisa de Internet'
          : 'voz do sistema') +
      ` · ${diag.localVoiceCount} locais / ${diag.totalVoices} instaladas.`;

    const select = $('voiceSelect');
    const prevVal = this.settings.voiceURI;
    select.innerHTML = '<option value="">Automática (prefere voz offline)</option>';
    for (const v of diag.voices) {
      const opt = document.createElement('option');
      opt.value = v.voiceURI;
      opt.textContent = `${v.name} (${v.lang})${v.localService ? ' · Offline' : ' · Online'}`;
      select.appendChild(opt);
    }
    select.value = prevVal;
  }

  async renderPacksList() {
    const container = $('packsList');
    container.innerHTML = '';
    const packs = (await this.storage.listCorridorPacks().catch(() => [])).map(localizePack);
    if (!packs.length) {
      container.innerHTML = '<p class="helper-text">Nenhum corredor guardado. Descarregue um acima quando tiver Internet.</p>';
      return;
    }
    for (const p of packs) {
      const isActive = this.activePack?.id === p.id;
      const card = document.createElement('div');
      card.className = 'pack-card';
      card.dataset.active = String(isActive);

      const title = document.createElement('strong');
      title.textContent = `${p.name}${isActive ? ' (activo)' : ''}`;

      const meta = document.createElement('div');
      meta.className = 'pack-meta';
      const dateStr = p.downloadedAt ? new Date(p.downloadedAt).toLocaleString('pt-PT') : 'data desconhecida';
      const metaLine = text => {
        const span = document.createElement('span');
        span.textContent = text;
        meta.appendChild(span);
      };
      metaLine(`Fonte: ${p.source || 'OpenStreetMap'}`);
      metaLine(`Descarregado: ${dateStr} · Versão ${p.version || '1.0'} · Tamanho: ${formatBytes(p.sizeBytes)}`);
      metaLine(`Cobertura: ${formatKmPt(p.coverage?.corridorLengthKm ?? '?')} · ${p.stats?.mappedSpeedSegmentCount ?? p.roadSegments?.length ?? 0} troços com limite · ${p.stats?.settlementCount ?? p.settlements?.length ?? 0} localidades · ${p.stats?.poiCount ?? p.pois?.length ?? 0} serviços`);

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      if (!isActive) {
        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'btn-secondary btn-sm';
        useBtn.textContent = 'Usar';
        useBtn.addEventListener('click', async () => {
          this.setActivePack(p);
          await this.storage.setKV('activePackId', p.id);
          await this.renderPacksList();
          this.renderSimTracks();
        });
        actions.appendChild(useBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-ghost btn-sm';
      delBtn.textContent = 'Eliminar';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`Eliminar o corredor «${p.name}»?`)) return;
        await this.storage.deleteCorridorPack(p.id);
        if (this.activePack?.id === p.id) {
          this.activePack = null;
          this.engine.setPack(null);
        }
        await this.renderPacksList();
        await this.verifyOfflineReadiness();
      });
      actions.appendChild(delBtn);

      card.append(title, meta, actions);
      container.appendChild(card);
    }
  }

  async startCorridorDownload() {
    const originVal = $('dlOriginSelect').value;
    const destVal = $('dlDestSelect').value;
    const destPreset = MOZAMBIQUE_PRESETS.find(p => p.id === destVal) || MOZAMBIQUE_PRESETS.find(p => p.id === 'maxixe');

    let origin;
    if (originVal === 'gps') {
      if (this.lastSnapshot?.position) {
        origin = {
          name: 'Ponto de partida',
          lat: this.lastSnapshot.position.lat,
          lon: this.lastSnapshot.position.lon,
        };
      } else {
        try {
          const pos = await new Promise((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 }),
          );
          origin = { name: 'Ponto de partida', lat: pos.coords.latitude, lon: pos.coords.longitude };
        } catch {
          this.showBanner('Posição GPS indisponível', 'Não foi possível ler a posição actual. Escolha uma cidade como partida.');
          return;
        }
      }
    } else {
      origin = MOZAMBIQUE_PRESETS.find(p => p.id === originVal) || MOZAMBIQUE_PRESETS[0];
    }

    if (origin.name === destPreset.name) {
      this.showBanner('Corredor inválido', 'A partida e o destino têm de ser diferentes.');
      return;
    }

    const wrap = $('dlProgressWrap');
    const bar = $('dlProgressBar');
    const txt = $('dlProgressText');
    const dlBtn = $('downloadCorridorBtn');
    const cancelBtn = $('cancelDownloadBtn');

    wrap.hidden = false;
    dlBtn.disabled = true;
    cancelBtn.hidden = false;

    try {
      const saved = await this.downloader.downloadCorridor({
        origin,
        destination: destPreset,
        storageLimitMb: this.settings.storageLimitMb,
        onProgress: p => {
          bar.value = p.percent;
          txt.textContent = p.message;
        },
      });
      this.setActivePack(saved);
      await this.storage.setKV('activePackId', saved.id);
      await this.renderPacksList();
      await this.verifyOfflineReadiness();
      this.renderSimTracks();
    } catch (err) {
      if (err.name === 'AbortError') {
        txt.textContent = 'Descarga interrompida. O progresso ficou guardado; toque em Descarregar para continuar.';
      } else if (isQuotaError(err)) {
        txt.textContent = `Limite de armazenamento: ${err.message}`;
      } else {
        txt.textContent = `Descarga interrompida (${err.message}). O progresso ficou guardado; tente de novo com melhor ligação.`;
      }
    } finally {
      dlBtn.disabled = false;
      cancelBtn.hidden = true;
    }
  }

  renderSimTracks() {
    const container = $('simTracksList');
    container.innerHTML = '';
    const tracks = buildSimulationTracks(this.activePack);
    if (!tracks.length) {
      container.innerHTML = '<p class="helper-text">Carregue primeiro um corredor para poder simular.</p>';
      return;
    }
    for (const track of tracks) {
      const card = document.createElement('div');
      card.className = 'sim-card';
      const title = document.createElement('strong');
      title.textContent = track.name;
      const desc = document.createElement('p');
      desc.className = 'helper-text';
      desc.textContent = `${track.description} (${track.fixes.length} posições)`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary btn-sm';
      btn.textContent = 'Simular';
      btn.addEventListener('click', () => {
        if (this.watchId !== null) this.stopLiveTrip();
        this.engine.resetTripState();
        const intervalMs = Number($('simSpeedSelect').value) || 650;
        $('simDialog').close();
        this.simulator.start(track, intervalMs);
      });
      card.append(title, desc, btn);
      container.appendChild(card);
    }
  }

  renderSimBanner(st) {
    const banner = $('simBanner');
    if (!st.running) {
      banner.hidden = true;
      if (st.completed) {
        $('tripStatusText').textContent = `Simulação terminada (${st.total} posições)`;
      }
      return;
    }
    banner.hidden = false;
    $('simBannerTitle').textContent = `A simular: ${st.trackName}`;
    $('simBannerMeta').textContent = `Posição ${st.index} de ${st.total}`;
  }

  async refreshHistoryStats() {
    try {
      const count = await this.storage.getGpsFixCount();
      const trips = await this.storage.listTrips();
      $('gpsStatsText').textContent = `${count} posições GPS em ${trips.length} ${trips.length === 1 ? 'viagem guardada' : 'viagens guardadas'} neste dispositivo.`;

      const ul = $('tripsList');
      ul.innerHTML = '';
      if (!trips.length) {
        ul.innerHTML = '<li class="helper-text">Ainda sem viagens registadas.</li>';
        return;
      }
      for (const t of trips.slice(0, 12)) {
        const li = document.createElement('li');
        li.className = 'trip-card';
        const started = new Date(t.startedAt).toLocaleString('pt-PT');
        const name = document.createElement('strong');
        name.textContent = t.destinationName;
        const info = document.createElement('span');
        info.className = 'helper-text';
        info.textContent = `${started} · ${t.fixCount} posições · máx. ${t.maxSpeedKmh} km/h`;
        li.append(name, info);
        ul.appendChild(li);
      }
    } catch {
      $('gpsStatsText').textContent = 'Histórico de viagens indisponível.';
    }
  }

  async exportHistory(format) {
    const fixes = await this.storage.getAllGpsFixes().catch(() => []);
    if (!fixes.length) {
      this.showBanner('Nada para exportar', 'Ainda não há posições GPS guardadas neste dispositivo.');
      return;
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    let blob, filename;
    if (format === 'gpx') {
      blob = new Blob([buildGpxExport(fixes, 'Road Companion Mozambique')], { type: 'application/gpx+xml' });
      filename = `road-companion-${stamp}.gpx`;
    } else {
      blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), count: fixes.length, fixes }, null, 2)], {
        type: 'application/json',
      });
      filename = `road-companion-${stamp}.json`;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }
}

const app = new RoadCompanionApp();
window.__roadCompanion = app; // Helpful for debugging & automated inspection
app.init();
