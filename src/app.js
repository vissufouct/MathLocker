/**
 * Road Companion PWA — Main Application Controller
 * Offline-first hands-free driving assistant for Mozambique (initial corridor: Maxixe, Inhambane Province).
 */

import {
  RoadEngine,
  DEFAULT_SETTINGS,
  VEHICLE_CATEGORIES,
  resolveVehicleCategory,
  POI_CATEGORY_LABELS,
  POI_CATEGORY_LABELS_PT,
  isPortugueseLang,
  formatEtaSpeech,
} from './road-engine.js';
import { CompanionStorage, buildGpxExport, isQuotaError } from './storage.js';
import { SpeechController } from './speech.js';
import { TrafficManager } from './traffic.js';
import { CorridorDownloader, MOZAMBIQUE_PRESETS } from './downloader.js';
import { buildSimulationTracks, TrackSimulator } from './simulator.js';

const BUNDLED_PACK_URL = './data/mozambique-en1-maxixe.json';
const BLUEPRINT_URL = './data/mozambique-speed-blueprint-v3.json';
const $ = id => document.getElementById(id);

function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDurationMin(totalMin) {
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function cardinalFromBearing(deg) {
  if (deg == null || !Number.isFinite(deg)) return '';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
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
      const savedSettings = await this.storage.getKV('settings', null);
      if (savedSettings) {
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...savedSettings,
          vehicleCategory: resolveVehicleCategory(savedSettings.vehicleCategory || savedSettings.vehicleClass).id,
          poiCategories: {
            ...DEFAULT_SETTINGS.poiCategories,
            ...(savedSettings.poiCategories || {}),
          },
        };
      }
    } catch (err) {
      this.showBanner('Storage Warning', `IndexedDB unavailable (${err.message}). Running in memory only.`);
    }

    this.applySettingsToSystems();
    this.syncSettingsForm();

    // Load or seed bundled EN1 corridor pack & Mozambique V3.0 georeferenced speed inventory
    await Promise.all([this.ensureBaselinePack(), this.loadBlueprint()]);
    await this.traffic.init();
    if (this.traffic.isConfigured() && navigator.onLine) {
      this.traffic.refresh(true, { pack: this.activePack, destination: this.engine.destination });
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
        this.showBanner('Persistent Storage', 'This browser does not support navigator.storage.persist().');
      } else if (res.granted) {
        this.showBanner('Persistent Storage Enabled', 'Browser granted persistent storage for offline corridor packs.');
      } else {
        this.showBanner('Persistent Storage', 'Browser kept best-effort storage. Install the PWA to Home Screen on Android Chrome to improve persistence.');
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
      this.renderBlueprintHudRef();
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
      ['togUnvalidatedNumericVoice', 'allowUnvalidatedNumericVoice'],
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
        if (key === 'noviceDriver' || key === 'allowUnvalidatedNumericVoice') {
          this.renderBlueprintHudRef();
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
        pack: this.activePack,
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
      const pack = this.activePack;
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
          lat, lon, accuracy: 9, speedMps: 80 / 3.6, headingDeg: 40, timestamp: Date.now(), simulated: true, note: 'EN1 Traffic Check Position',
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
              title: 'Passed incident behind vehicle (should be hidden)',
              road: 'EN1',
              severity: 'minor',
              lat: behindLat,
              lon: behindLon,
              reportedAt: new Date().toISOString(),
            },
            {
              id: `sim-ahead-1-${Date.now()}`,
              title: 'Roadworks single-lane bridge control',
              road: 'EN1',
              severity: 'major',
              delayMinutes: 11,
              lat: aheadNearLat,
              lon: aheadNearLon,
              reportedAt: new Date().toISOString(),
            },
            {
              id: `sim-ahead-2-${Date.now()}`,
              title: 'Broken down truck partially blocking northbound lane',
              road: 'EN1',
              severity: 'moderate',
              delayMinutes: 5,
              lat: aheadFarLat,
              lon: aheadFarLon,
              reportedAt: new Date().toISOString(),
            },
          ],
          flow: {
            provider: 'Simulated Live Flow',
            currentSpeedKmh: 34,
            freeFlowSpeedKmh: 80,
            confidence: 0.85,
            roadClosure: false,
            congested: true,
            probeAheadKm: 3.0,
          },
        },
        'Simulated Located Traffic (EN1)',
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
              title: 'Slow traffic reported near Xai-Xai bridge',
              road: 'EN1',
              severity: 'minor',
              reportedAt: new Date(twentyFiveMinAgo).toISOString(),
            },
          ],
        },
        'Simulated Traffic Feed',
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
          'Storage Limit Handled Safely',
          `${err.message} Active GPS tracking and cached packs were NOT disrupted.`,
        );
        $('simDialog').close();
      }
    });

    // Privacy & Export buttons
    $('exportJsonBtn').addEventListener('click', () => this.exportHistory('json'));
    $('exportGpxBtn').addEventListener('click', () => this.exportHistory('gpx'));
    $('deleteHistoryBtn').addEventListener('click', async () => {
      if (!confirm('Permanently delete all locally stored GPS coordinates and trip logs?')) return;
      await this.storage.clearGpsHistory();
      await this.refreshHistoryStats();
      this.showBanner('GPS History Deleted', 'All local GPS coordinates and trip records were removed from this device.');
    });
  }

  updateTrafficProviderFields() {
    const p = this.settings.trafficProvider || 'none';
    $('trafficApiKeyWrap').hidden = p !== 'tomtom' && p !== 'here';
    $('trafficUrlWrap').hidden = p !== 'custom';
    $('enrichTomTomSpeedBtn').hidden = p !== 'tomtom';
    $('trafficQuickActionBtn').textContent = this.traffic.isConfigured() ? 'Refresh' : 'Setup';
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
    $('togUnvalidatedNumericVoice').checked = Boolean(this.settings.allowUnvalidatedNumericVoice);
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
    this.renderBlueprintHudRef();
    this.renderBlueprintViewer();
  }

  renderBlueprintHudRef(bpCtx = null, snap = this.lastSnapshot) {
    const el = $('blueprintRefLine');
    if (!el) return;
    const cat = bpCtx?.vehicleCategory || resolveVehicleCategory(this.settings.vehicleCategory || this.settings.vehicleClass);
    const novice = bpCtx != null ? Boolean(bpCtx.noviceDriver) : Boolean(this.settings.noviceDriver);
    const inside = bpCtx?.legalInsideKmh ?? cat.insideKmh;
    const outside = bpCtx?.legalOutsideKmh ?? (novice ? Math.min(cat.outsideKmh, 90) : cat.outsideKmh);
    const seg = bpCtx?.matchedCorridorSegment || snap?.blueprintContext?.matchedCorridorSegment || null;
    const approx = bpCtx?.approxLocationSpeedKmh ?? (
      snap?.mappedLimitKmh != null
        ? Math.min(snap.mappedLimitKmh, outside)
        : seg?.osm_maxspeed_kmh != null
          ? Math.min(seg.osm_maxspeed_kmh, outside)
          : snap?.currentSettlement
            ? inside
            : outside
    );
    const voiceMode = (bpCtx?.allowUnvalidatedNumericVoice ?? this.settings.allowUnvalidatedNumericVoice)
      ? `Vel. aprox. local: ~${approx} km/h`
      : 'V3.0: voz não numérica';

    let text = `${voiceMode} · Art. 33: ${inside} dentro / ${outside} fora${novice ? ' (<1 ano máx. 90)' : ''}`;
    if (seg) {
      const osmVal = seg.osm_maxspeed_kmh != null ? `${seg.osm_maxspeed_kmh} km/h OSM` : 'sem valor OSM';
      text += ` · ${seg.road_id} way ${seg.osm_way_id} (${seg.direction}, ${osmVal}${seg.nearby_zone ? `, ${seg.nearby_zone}` : ''})`;
    }
    el.textContent = text;
    el.hidden = false;
    this.renderSpeedLimitCard(snap, bpCtx);
  }

  renderSpeedLimitCard(snap = null, bpCtxOverride = null) {
    const sign = $('speedLimitSign');
    if (!sign) return;
    const cat = bpCtxOverride?.vehicleCategory || resolveVehicleCategory(this.settings.vehicleCategory || this.settings.vehicleClass);
    const novice = bpCtxOverride != null ? Boolean(bpCtxOverride.noviceDriver) : Boolean(this.settings.noviceDriver);
    const legalInside = bpCtxOverride?.legalInsideKmh ?? cat.insideKmh;
    const legalOutside = bpCtxOverride?.legalOutsideKmh ?? (novice ? Math.min(cat.outsideKmh, 90) : cat.outsideKmh);
    const bpCtx = bpCtxOverride || snap?.blueprintContext || null;
    const mappedLimitKmh = snap?.mappedLimitKmh ?? null;
    const limitStatus = snap?.limitStatus ?? 'unknown';
    const speeding = Boolean(snap?.speeding);
    const matchedLimitSource = snap?.matchedLimitSource ?? null;

    if (mappedLimitKmh != null) {
      const isVerified = limitStatus === 'verified';
      const displayKmh = Math.min(mappedLimitKmh, legalOutside);
      sign.dataset.state = speeding ? 'speeding' : 'mapped';
      $('speedLimitValue').textContent = String(displayKmh);
      $('speedLimitTag').textContent = speeding ? 'SLOW DOWN' : (isVerified ? 'VERIFIED' : 'OSM APROX.');
      const srcLabel = matchedLimitSource === 'TomTom Snap to Roads' ? 'TomTom' : 'OSM';
      $('limitCaption').textContent = isVerified
        ? `${srcLabel} verified · Signs take precedence`
        : `${srcLabel} aprox. por validar · Signs take precedence`;
      return;
    }

    if (this.settings.allowUnvalidatedNumericVoice) {
      const inTown = Boolean(snap?.currentSettlement);
      const v3OsmKmh = bpCtx?.matchedCorridorSegment?.osm_maxspeed_kmh ?? null;
      const approxKmh =
        v3OsmKmh != null
          ? Math.min(v3OsmKmh, legalOutside)
          : inTown
            ? legalInside
            : legalOutside;
      const isPoorGps = limitStatus === 'uncertain-gps';
      sign.dataset.state = speeding ? 'speeding' : 'approx';
      $('speedLimitValue').textContent = String(approxKmh);
      $('speedLimitTag').textContent = speeding
        ? 'SLOW DOWN'
        : isPoorGps
          ? 'GPS FRACO'
          : v3OsmKmh != null
            ? 'OSM APROX.'
            : 'APROX.';
      $('limitCaption').textContent = isPoorGps
        ? 'GPS accuracy low · Art. 33 approx. only — follow signs'
        : v3OsmKmh != null
          ? 'V3.0 OSM approx. · Signs take precedence'
          : inTown
            ? `Aprox. em ${snap.currentSettlement.name} (Art. 33) · Signs take precedence`
            : snap
              ? 'Aprox. fora localidade (Art. 33) · Signs take precedence'
              : 'Ref. aprox. Art. 33 · Signs take precedence';
      return;
    }

    sign.dataset.state = 'unknown';
    $('speedLimitValue').textContent = '?';
    $('speedLimitTag').textContent = 'UNKNOWN';
    $('limitCaption').textContent =
      limitStatus === 'uncertain-gps'
        ? 'GPS accuracy too low — follow road signs'
        : limitStatus === 'no-data'
          ? 'No offline speed data — follow road signs'
          : 'Limit not mapped here — follow road signs';
  }

  renderBlueprintViewer() {
    const thead = $('blueprintTableHead');
    const tbody = $('blueprintZonesBody');
    const summaryEl = $('blueprintSummaryText');
    const histEl = $('blueprintHistNote');
    if (!thead || !tbody || !summaryEl || !histEl) return;

    if (!this.blueprint?.corridor_n1_n5?.length) {
      summaryEl.textContent = 'Mozambique V3.0 georeferenced speed inventory not loaded yet.';
      tbody.innerHTML = '';
      histEl.hidden = true;
      return;
    }

    const s = this.blueprint.summary;
    summaryEl.textContent =
      `${this.blueprint.title} · V${this.blueprint.version} (${this.blueprint.date}) · ` +
      `Nacional: ${s.nationalExtract.total} segmentos (${s.nationalExtract.numeric} numéricos / ${s.nationalExtract.nonNumeric} sem valor) · ` +
      `Corredor N1/N5 (${s.priorityCorridorN1N5.approxKm} km): ${s.priorityCorridorN1N5.total} ways (${s.priorityCorridorN1N5.numeric} com valor OSM, 0 validados em campo; voice_alert_numeric_enabled = false).`;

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
      setHeaders(['Ref OSM', 'Total ways', 'Numéricos', 'Sem valor', 'Valores OSM (km/h)']);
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
          this.showBanner('Offline Data Missing', `Could not load baseline EN1 corridor pack (${err.message}).`);
        }
      }
    }

    if (chosen) {
      this.setActivePack(chosen);
    }
  }

  setActivePack(pack) {
    this.activePack = pack;
    this.engine.setPack(pack);
    $('corridorSubtitle').textContent = pack ? `${pack.name} · v${pack.version}` : 'No offline pack loaded';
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
    let shellSummary = 'Service worker not yet active (reload once after install)';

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
          ? `Cached ${reply.cachedCount}/${reply.totalExpected} assets (${reply.cacheVersion})`
          : `Missing ${reply?.missing?.length ?? '?'} cached assets`;
      } catch {
        shellSummary = 'Cache check timed out — reload once online';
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

    $('chkSw').textContent = `${swActive ? '✓' : '…'} Service Worker: ${swSupported ? (swActive ? 'Active' : 'Registering (reload once)') : 'Unsupported'}`;
    $('chkShell').textContent = `${shellReady ? '✓' : '…'} App Shell Cache: ${shellSummary}`;
    $('chkDb').textContent = `${dbReady ? '✓' : '✗'} Offline Corridor Pack: ${dbReady ? `${this.activePack.name} (${formatBytes(storageStatus.packsBytes)})` : 'None saved'}`;
    $('chkPersist').textContent = `${storageStatus.persisted ? '✓' : '○'} Persistent Storage: ${storageStatus.persisted === true ? 'Granted' : storageStatus.persistSupported ? 'Not granted (best effort)' : 'Not supported'}`;
    $('chkVoice').textContent = `${voiceDiag.localVoiceCount > 0 ? '✓' : '○'} Local Offline Voices: ${voiceDiag.localVoiceCount} local / ${voiceDiag.totalVoices} total`;

    const usageStr = storageStatus.usageBytes != null
      ? `Used ${formatBytes(storageStatus.usageBytes)} of ${formatBytes(storageStatus.quotaBytes)} browser quota · Corridor packs: ${formatBytes(storageStatus.packsBytes)} (cap ${this.settings.storageLimitMb} MB)`
      : `Corridor packs: ${formatBytes(storageStatus.packsBytes)} (cap ${this.settings.storageLimitMb} MB)`;
    $('storageQuotaText').textContent = usageStr;

    const pill = $('offlineReadyPill');
    if (shellReady && dbReady) {
      pill.textContent = 'Offline Ready';
      pill.dataset.state = 'ok';
    } else if (dbReady) {
      pill.textContent = 'Data Cached';
      pill.dataset.state = 'warn';
    } else {
      pill.textContent = 'Setup Needed';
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
    btn.textContent = this.settings.muted ? 'Voice Muted' : 'Voice On';
    btn.setAttribute('aria-pressed', String(this.settings.muted));
  }

  isTripActive() {
    return this.watchId !== null || this.simulator.running;
  }

  async acquireWakeLock(userInitiated = false) {
    if (!('wakeLock' in navigator)) {
      if (userInitiated) {
        this.showBanner('Wake Lock Unavailable', 'Screen Wake Lock is not supported in this browser. Keep the screen awake manually while driving.');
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
        this.showBanner('Wake Lock Denied', `Could not lock screen awake (${err.message}).`);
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
    btn.textContent = active ? 'Wake Lock: On' : 'Wake Lock: Off';
    btn.setAttribute('aria-pressed', String(active));
  }

  startLiveTrip() {
    if (!('geolocation' in navigator)) {
      this.showBanner('GPS Unavailable', 'This browser does not support Geolocation.');
      this.speech.enqueue({ text: 'GPS is unavailable in this browser.', priority: 1, dedupKey: 'no-gps' });
      return;
    }

    if (window.isSecureContext === false) {
      this.showBanner('HTTPS Required', 'Browser GPS requires an HTTPS connection (or localhost).');
      return;
    }

    this.simulator.stop(false);
    this.engine.resetTripState();

    this.currentTrip = {
      id: `trip-${Date.now()}`,
      startedAt: Date.now(),
      endedAt: null,
      destinationName: this.engine.destination?.name || 'Maxixe, Inhambane Province',
      fixCount: 0,
      maxSpeedKmh: 0,
    };

    const btn = $('startStopBtn');
    btn.dataset.running = 'true';
    $('startStopLabel').textContent = 'Stop Trip';
    $('tripStatusText').textContent = 'Requesting location permission…';

    if (this.settings.wakeLockEnabled) {
      this.acquireWakeLock(false);
    }

    this.watchId = navigator.geolocation.watchPosition(
      pos => {
        const { latitude, longitude, accuracy, speed, heading } = pos.coords;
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
        ? `Viagem iniciada para ${this.currentTrip.destinationName}. Os sinais de trânsito têm sempre prioridade.`
        : `Trip started to ${this.currentTrip.destinationName}. Road signs always take precedence.`,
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
    this.releaseWakeLock();

    if (this.currentTrip) {
      this.currentTrip.endedAt = Date.now();
      this.storage.saveTrip(this.currentTrip).catch(() => {});
      this.currentTrip = null;
    }

    const btn = $('startStopBtn');
    btn.dataset.running = 'false';
    $('startStopLabel').textContent = 'Start Trip';
    $('tripStatusText').textContent = 'Trip stopped';
    $('gpsAccPill').textContent = 'GPS off';
    $('gpsAccPill').dataset.state = 'idle';
    const isPt = isPortugueseLang(this.settings.language);
    this.speech.enqueue({
      text: isPt ? 'Viagem terminada.' : 'Trip stopped.',
      priority: 2,
      dedupKey: `trip-stop-${Date.now()}`,
      force: true,
    });
  }

  handleGeolocationError(err) {
    let title = 'GPS Error';
    let msg = err.message || 'Unable to acquire location.';

    if (err.code === 1) {
      // PERMISSION_DENIED
      title = 'Location Permission Denied';
      msg = 'Location access was blocked. Allow location permission for this site in your browser address bar or Android Site Settings, then tap Start Trip again. You can still test offline playback via Simulate.';
      this.stopLiveTrip();
    } else if (err.code === 2) {
      title = 'GPS Signal Unavailable';
      msg = 'Waiting for satellite lock. Ensure device Location / GPS is enabled with clear sky view.';
    } else if (err.code === 3) {
      title = 'GPS Timeout';
      msg = 'Still searching for GPS fix. Tracking remains active and will update automatically when signal improves.';
    }

    $('tripStatusText').textContent = title;
    $('gpsAccPill').textContent = err.code === 1 ? 'GPS Denied' : 'No Fix';
    $('gpsAccPill').dataset.state = 'warn';
    this.showBanner(title, msg);
  }

  async handlePositionFix(fix) {
    const snap = this.engine.processFix(fix);
    this.lastSnapshot = snap;
    this.renderTelemetry(snap, fix);

    // Keep TrafficManager updated with vehicle position & route progress so distances ahead update live
    this.traffic.updateContext({
      position: snap.position,
      routeMatch: snap.routeMatch,
      pack: this.activePack,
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
          mappedLimitKmh: snap.mappedLimitKmh,
        })
        .catch(err => {
          if (isQuotaError(err)) {
            this.showBanner('Device Storage Full', 'GPS history could not be saved (storage quota reached). Export or delete old logs while parked; live tracking continues.');
          }
        });
    }

    // Dispatch new alerts to speech queue & persistent alert log
    for (const alert of snap.alerts) {
      this.speech.enqueue({
        text: alert.text,
        priority: alert.priority,
        dedupKey: alert.dedupKey,
      });
      this.storage.addAlert(alert).catch(() => {});
      this.prependAlertRow(alert);
    }
  }

  renderTelemetry(snap, rawFix) {
    const {
      position,
      gpsQuality,
      mappedLimitKmh,
      matchedLimitSource,
      limitStatus,
      speeding,
      matchedRoadName,
      upcomingSpeedChange,
      upcomingSettlement,
      upcomingCaution,
    } = snap;

    // Speed
    $('speedValue').textContent = position.speedKmh != null ? String(position.speedKmh) : '--';
    $('tripStatusText').textContent = rawFix.simulated
      ? (rawFix.note || 'Simulated GPS active')
      : 'Live GPS tracking';
    $('speedSourceText').textContent =
      position.speedSource === 'gps'
        ? 'GPS speed'
        : position.speedSource === 'derived'
          ? 'Derived from GPS fixes'
          : 'Speed unavailable';

    // GPS Accuracy pill
    const accPill = $('gpsAccPill');
    const accText = position.accuracy != null ? `±${Math.round(position.accuracy)}m` : '±?m';
    accPill.textContent = gpsQuality === 'poor' ? `Poor GPS ${accText}` : `GPS ${accText}`;
    accPill.dataset.state = gpsQuality === 'poor' ? 'poor' : 'good';

    // Coordinates & road
    const dir = cardinalFromBearing(position.headingDeg);
    $('coordsText').textContent = `${position.lat.toFixed(5)}, ${position.lon.toFixed(5)}${dir ? ` · ${dir}` : ''}`;
    $('roadNameText').textContent = matchedRoadName
      ? `Road: ${matchedRoadName}`
      : snap.routeMatch?.onRoute
        ? `On EN1 corridor (km ${snap.routeMatch.routeKm.toFixed(1)})`
        : 'Road: Off cached corridor';

    // Speed Limit card & Art. 33 blueprint reference (always updates with mapped OSM or approximate location speed)
    this.renderBlueprintHudRef(snap.blueprintContext, snap);

    // Early Warning Lookahead Strip (calm advance notice with estimated minutes before speed drops, towns, cautions, or beach turnoffs)
    const earlyStrip = $('earlyWarningStrip');
    const nextBeach = snap.nextBeachEntrance;
    const isPt = isPortugueseLang(this.settings.language);
    if (upcomingSpeedChange) {
      const distStr =
        upcomingSpeedChange.distanceAheadMeters < 1000
          ? `${Math.round(upcomingSpeedChange.distanceAheadMeters / 50) * 50} m`
          : `${upcomingSpeedChange.distanceAheadKm.toFixed(1)} km`;
      const etaStr = formatEtaSpeech(upcomingSpeedChange.distanceAheadKm, position.speedKmh, isPt);
      const upcomingVerified = Boolean(
        upcomingSpeedChange.segment?.voice_alert_numeric_enabled === true ||
        upcomingSpeedChange.segment?.status === 'verified' ||
        upcomingSpeedChange.segment?.verified_at,
      );
      if (upcomingVerified || this.settings.allowUnvalidatedNumericVoice) {
        $('earlyWarningBadge').textContent = upcomingSpeedChange.isDrop
          ? `↓ ${upcomingSpeedChange.maxSpeedKmh} km/h`
          : `AHEAD ${upcomingSpeedChange.maxSpeedKmh}`;
        $('earlyWarningText').textContent =
          `${upcomingVerified ? 'Verified' : 'OSM unvalidated'} limit ${upcomingSpeedChange.isDrop ? 'drops to' : 'is'} ${upcomingSpeedChange.maxSpeedKmh} km/h in ${distStr} (${etaStr}) — watch road signs.`;
      } else {
        $('earlyWarningBadge').textContent = 'SINALIZAÇÃO';
        $('earlyWarningText').textContent =
          `Possível redução de velocidade à frente em ${distStr} (${etaStr}) — Atenção, respeite a sinalização.`;
      }
      earlyStrip.hidden = false;
    } else if (upcomingCaution) {
      const distStr =
        upcomingCaution.distanceAheadMeters < 1000
          ? `${Math.round(upcomingCaution.distanceAheadMeters / 50) * 50} m`
          : `${upcomingCaution.distanceAheadKm.toFixed(1)} km`;
      const etaStr = formatEtaSpeech(upcomingCaution.distanceAheadKm, position.speedKmh, isPt);
      $('earlyWarningBadge').textContent = 'CAUTION';
      $('earlyWarningText').textContent = `${upcomingCaution.zone.label} ahead in ${distStr} (${etaStr}) — check signs and slow as needed.`;
      earlyStrip.hidden = false;
    } else if (upcomingSettlement) {
      const distStr =
        upcomingSettlement.edgeAheadMeters < 1000
          ? `${Math.round(upcomingSettlement.edgeAheadMeters / 50) * 50} m`
          : `${upcomingSettlement.edgeAheadKm.toFixed(1)} km`;
      const etaStr = formatEtaSpeech(upcomingSettlement.edgeAheadKm, position.speedKmh, isPt);
      const townApprox = snap.blueprintContext?.legalInsideKmh ?? 60;
      $('earlyWarningBadge').textContent = `LOCALIDADE · ~${townApprox}`;
      $('earlyWarningText').textContent = `Atenção, aproximação de localidade: ${upcomingSettlement.settlement.name} (${distStr}, ${etaStr}) · Vel. aprox. ${townApprox} km/h. Respeite a sinalização.`;
      earlyStrip.hidden = false;
    } else if (this.settings.beachResortAlerts && nextBeach && nextBeach.distanceAheadKm <= 2.5) {
      const distStr =
        nextBeach.distanceAheadKm < 1
          ? `${Math.round(nextBeach.distanceAheadMeters / 50) * 50} m`
          : `${nextBeach.distanceAheadKm.toFixed(1)} km`;
      const etaStr = formatEtaSpeech(nextBeach.distanceAheadKm, position.speedKmh, isPt);
      $('earlyWarningBadge').textContent = 'BEACH TURNOFF';
      $('earlyWarningText').textContent = `${nextBeach.name} in ${distStr} (${etaStr})${nextBeach.junctionHint ? ` · ${nextBeach.junctionHint}` : ''}.`;
      earlyStrip.hidden = false;
    } else {
      earlyStrip.hidden = true;
    }

    // Settlement & Next Beach / Resort Entrance
    const settle = snap.currentSettlement || snap.nearestSettlement;
    if (settle) {
      $('settlementName').textContent = settle.name;
      $('settlementBadge').textContent = settle.inside ? 'Inside' : `${settle.distanceKm} km`;
      $('settlementBadge').dataset.tone = settle.inside ? 'ok' : 'neutral';
      const kind = settle.placeType ? settle.placeType.charAt(0).toUpperCase() + settle.placeType.slice(1) : 'Settlement';
      $('settlementDetail').textContent = settle.inside
        ? `${kind}${settle.district ? ` · ${settle.district}` : ''} (geofence active)`
        : `Nearest ${kind.toLowerCase()} · ${settle.distanceKm} km away`;
    } else {
      $('settlementName').textContent = 'No mapped settlement nearby';
      $('settlementBadge').textContent = 'Unmapped';
      $('settlementDetail').textContent = 'Download a corridor pack covering your current area.';
    }

    const beachEl = $('beachEntranceLine');
    if (nextBeach && this.settings.beachResortAlerts) {
      const beachEta = formatEtaSpeech(nextBeach.distanceAheadKm, position.speedKmh, isPt);
      beachEl.textContent = `Next beach/resort entrance: ${nextBeach.shortName || nextBeach.name} (${nextBeach.distanceAheadKm} km · ${beachEta} · ${nextBeach.junctionHint})`;
      beachEl.hidden = false;
    } else {
      beachEl.hidden = true;
    }

    // Next Service Ahead
    const nextSvc = snap.nextService;
    const moreList = $('moreServicesList');
    moreList.innerHTML = '';

    if (nextSvc) {
      const catLabel = POI_CATEGORY_LABELS[nextSvc.category] || 'Service';
      const svcEta = formatEtaSpeech(nextSvc.distanceAheadKm, position.speedKmh, isPt);
      $('serviceCatBadge').textContent = `${catLabel} · ${nextSvc.distanceAheadKm} km`;
      $('serviceCatBadge').dataset.tone = nextSvc.category === 'fuel' || nextSvc.category === 'hospital' ? 'ok' : 'neutral';
      $('serviceName').textContent = nextSvc.name;

      const basisNote = nextSvc.distanceBasis === 'route' ? 'ahead along route' : 'bearing estimate ahead';
      const hoursText = nextSvc.openingHoursVerified
        ? `Hours: ${nextSvc.openingHours}`
        : 'Opening hours unverified';
      $('serviceDetail').innerHTML = `${nextSvc.distanceAheadKm} km (${svcEta}) ${basisNote} <span class="hours-pill" data-verified="${nextSvc.openingHoursVerified}">${hoursText}</span>`;

      for (const extra of snap.nextServices.slice(1, 3)) {
        const li = document.createElement('li');
        li.className = 'mini-service-item';
        const left = document.createElement('span');
        left.textContent = `${POI_CATEGORY_LABELS[extra.category] || extra.category}: ${extra.name}`;
        const right = document.createElement('span');
        right.textContent = `${extra.distanceAheadKm} km · ${extra.openingHoursVerified ? extra.openingHours : 'Hours unverified'}`;
        li.append(left, right);
        moreList.appendChild(li);
      }
    } else {
      $('serviceCatBadge').textContent = 'Unavailable';
      $('serviceCatBadge').dataset.tone = 'warn';
      $('serviceName').textContent = 'No mapped services ahead';
      $('serviceDetail').textContent = snap.servicesDisclosure || 'No offline service data available ahead.';
    }

    // Destination & ETA (explicitly labeled as estimate)
    const dest = snap.destinationEstimate;
    if (dest?.available) {
      $('destName').textContent = dest.destinationName;
      const etaTime = new Date(dest.etaIso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      $('etaBasisBadge').textContent = dest.reliableRoute ? 'Route Estimate' : 'Straight-Line Est.';
      $('etaBasisBadge').dataset.tone = dest.reliableRoute ? 'ok' : 'warn';
      $('destEtaLine').textContent = dest.reliableRoute
        ? `Est. ${dest.remainingKm} km remaining · ~${formatDurationMin(dest.etaMinutes)} (ETA ~${etaTime})`
        : `Off cached route — ~${dest.straightKm} km straight-line (~${formatDurationMin(dest.etaMinutes)} rough est.)`;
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
            ? `Ahead ${item.distanceAheadKm} km${item.positionBasis === 'route-ahead' ? ' on route' : ''} · `
            : '';
        const delayTag = item.delayMinutes ? ` (+${item.delayMinutes} min)` : '';
        const road = item.road ? `[${item.road}] ` : '';
        const statusPrefix = state.isLive ? '' : '(Cached / unverified) ';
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
      ? (state.isLive ? 'Trânsito à frente' : 'Registo de trânsito em cache')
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
      this.showBanner('No Corridor Pack', 'Load or download a corridor pack first.');
      return;
    }
    const apiKey = ($('trafficApiKeyInput').value || this.settings.trafficApiKey || '').trim();
    if (!apiKey) {
      this.showBanner('TomTom Key Needed', 'Paste your free TomTom API key (developer.tomtom.com) above, then tap Enrich Offline Speed Limits.');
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
      txt.textContent = `Speed enrichment paused: ${err.message}`;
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
    const approxKmh = s.blueprintContext?.approxLocationSpeedKmh ?? s.mappedLimitKmh ?? 60;
    if (s.mappedLimitKmh != null) {
      parts.push(isPt
        ? `Velocidade aproximada nesta localização: cerca de ${approxKmh} quilómetros por hora. Respeite a sinalização.`
        : `Approximate speed at this location: about ${approxKmh} kilometres per hour. Follow road signs.`);
    } else {
      parts.push(isPt
        ? `Limite exacto não mapeado. Velocidade aproximada nesta localização: cerca de ${approxKmh} quilómetros por hora. Respeite a sinalização.`
        : `Exact limit unmapped. Approximate speed at this location: about ${approxKmh} kilometres per hour. Follow road signs.`);
    }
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
      force: true,
    });
  }

  renderAlertLog(alerts) {
    const list = $('alertLogList');
    list.innerHTML = '';
    if (!alerts || !alerts.length) {
      list.innerHTML = '<li class="alert-empty">No road alerts yet. Start a trip or run a parked simulation.</li>';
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
      speed_limit: 'Speed',
      speeding: 'Speeding',
      early_speed: 'Early Warn',
      caution: 'Caution',
      traffic: 'Traffic',
      settlement: 'Town',
      beach_resort: 'Beach/Resort',
      poi: 'Service',
    };
    const li = document.createElement('li');
    li.className = 'alert-row';
    li.dataset.priority = String(alert.priority ?? 3);
    const left = document.createElement('span');
    const tagText = CAT_TAGS[alert.category] || 'Alert';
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
      $('voiceDiagText').textContent = 'Web Speech Synthesis is not supported by this browser.';
      return;
    }
    $('voiceDiagText').textContent =
      `Active voice: ${diag.activeVoiceName} (${diag.activeVoiceLang}) · ` +
      (diag.activeVoiceLocal === true
        ? 'Local offline voice'
        : diag.activeVoiceLocal === false
          ? 'Network voice (may not work offline)'
          : 'Default system voice') +
      ` · ${diag.localVoiceCount} local / ${diag.totalVoices} total installed.`;

    const select = $('voiceSelect');
    const prevVal = this.settings.voiceURI;
    select.innerHTML = '<option value="">Auto (prefer local offline voice)</option>';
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
    const packs = await this.storage.listCorridorPacks().catch(() => []);
    if (!packs.length) {
      container.innerHTML = '<p class="helper-text">No offline corridor packs saved. Download one above while connected.</p>';
      return;
    }
    for (const p of packs) {
      const isActive = this.activePack?.id === p.id;
      const card = document.createElement('div');
      card.className = 'pack-card';
      card.dataset.active = String(isActive);

      const title = document.createElement('strong');
      title.textContent = `${p.name}${isActive ? ' (Active)' : ''}`;

      const meta = document.createElement('div');
      meta.className = 'pack-meta';
      const dateStr = p.downloadedAt ? new Date(p.downloadedAt).toLocaleString() : 'Unknown';
      meta.innerHTML = `
        <span>Source: ${p.source || 'OpenStreetMap'}</span>
        <span>Downloaded: ${dateStr} · Version ${p.version || '1.0'} · Size: ${formatBytes(p.sizeBytes)}</span>
        <span>Coverage: ${p.coverage?.corridorLengthKm ?? '?'} km corridor · ${p.stats?.mappedSpeedSegmentCount ?? p.roadSegments?.length ?? 0} speed segments · ${p.stats?.settlementCount ?? p.settlements?.length ?? 0} settlements · ${p.stats?.poiCount ?? p.pois?.length ?? 0} POIs</span>
      `;

      const actions = document.createElement('div');
      actions.className = 'row-actions';
      if (!isActive) {
        const useBtn = document.createElement('button');
        useBtn.type = 'button';
        useBtn.className = 'btn-secondary btn-sm';
        useBtn.textContent = 'Use Pack';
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
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (!confirm(`Delete offline pack "${p.name}"?`)) return;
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
          name: 'Current GPS',
          lat: this.lastSnapshot.position.lat,
          lon: this.lastSnapshot.position.lon,
        };
      } else {
        try {
          const pos = await new Promise((resolve, reject) =>
            navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 }),
          );
          origin = { name: 'Current GPS', lat: pos.coords.latitude, lon: pos.coords.longitude };
        } catch {
          this.showBanner('GPS Position Unavailable', 'Could not read current GPS position for download start point. Choose a city preset instead.');
          return;
        }
      }
    } else {
      origin = MOZAMBIQUE_PRESETS.find(p => p.id === originVal) || MOZAMBIQUE_PRESETS[0];
    }

    if (origin.name === destPreset.name) {
      this.showBanner('Invalid Corridor', 'Start point and destination must be different.');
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
        txt.textContent = 'Download paused/cancelled. Progress checkpoint saved — tap Download / Resume to continue later.';
      } else if (isQuotaError(err)) {
        txt.textContent = `Storage limit error: ${err.message}`;
      } else {
        txt.textContent = `Download paused (${err.message}). Checkpoint saved — retry when connectivity improves.`;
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
      container.innerHTML = '<p class="helper-text">Load or download a corridor pack first to run GPS simulations.</p>';
      return;
    }
    for (const track of tracks) {
      const card = document.createElement('div');
      card.className = 'sim-card';
      const title = document.createElement('strong');
      title.textContent = track.name;
      const desc = document.createElement('p');
      desc.className = 'helper-text';
      desc.textContent = `${track.description} (${track.fixes.length} fixes)`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-primary btn-sm';
      btn.textContent = 'Replay Track';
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
        $('tripStatusText').textContent = `Simulation finished (${st.total} fixes)`;
      }
      return;
    }
    banner.hidden = false;
    $('simBannerTitle').textContent = `Simulating: ${st.trackName}`;
    $('simBannerMeta').textContent = `Fix ${st.index} of ${st.total} · Running offline road-matching engine`;
  }

  async refreshHistoryStats() {
    try {
      const count = await this.storage.getGpsFixCount();
      const trips = await this.storage.listTrips();
      $('gpsStatsText').textContent = `${count} GPS fixes across ${trips.length} recorded trip${trips.length === 1 ? '' : 's'} saved locally on this device.`;

      const ul = $('tripsList');
      ul.innerHTML = '';
      if (!trips.length) {
        ul.innerHTML = '<li class="helper-text">No live trips recorded yet.</li>';
        return;
      }
      for (const t of trips.slice(0, 12)) {
        const li = document.createElement('li');
        li.className = 'trip-card';
        const started = new Date(t.startedAt).toLocaleString();
        li.innerHTML = `<strong>${t.destinationName}</strong><span class="helper-text">${started} · ${t.fixCount} fixes · Max ${t.maxSpeedKmh} km/h</span>`;
        ul.appendChild(li);
      }
    } catch {
      $('gpsStatsText').textContent = 'IndexedDB trip history unavailable.';
    }
  }

  async exportHistory(format) {
    const fixes = await this.storage.getAllGpsFixes().catch(() => []);
    if (!fixes.length) {
      this.showBanner('Nothing to Export', 'No live GPS fixes have been saved on this device yet.');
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
