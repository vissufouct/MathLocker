/**
 * Hands-free Speech Synthesis manager for Road Companion.
 * Prefers local offline voices, avoids overlapping speech via priority queueing,
 * deduplicates repeated messages, and supports offline voice diagnostics.
 */

export class SpeechController {
  constructor(options = {}) {
    this.supported = typeof window !== 'undefined' && 'speechSynthesis' in window;
    this.language = options.language || 'pt-PT';
    this.voiceURI = options.voiceURI || '';
    this.volume = options.volume ?? 1.0;
    this.rate = options.rate ?? 1.0;
    this.muted = Boolean(options.muted);

    this.voices = [];
    this.queue = [];
    this.speaking = false;
    this.recentSpoken = new Map(); // dedupKey -> timestamp
    this.onVoicesChange = options.onVoicesChange || null;
    this.onSpeakEvent = options.onSpeakEvent || null;

    if (this.supported) {
      this._loadVoices(false);
      if (typeof window.speechSynthesis.addEventListener === 'function') {
        window.speechSynthesis.addEventListener('voiceschanged', () => this._loadVoices(true));
      } else {
        window.speechSynthesis.onvoiceschanged = () => this._loadVoices(true);
      }
    }
  }

  _loadVoices(notify = false) {
    if (!this.supported) return;
    try {
      const list = window.speechSynthesis.getVoices() || [];
      // Sort: local voices first, then matching language, then alphabetical
      this.voices = [...list].sort((a, b) => {
        if (a.localService !== b.localService) return a.localService ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      if (notify && this.onVoicesChange) {
        this.onVoicesChange(this.getDiagnostics(false));
      }
    } catch {
      this.voices = [];
    }
  }

  configure(partial) {
    if (partial.language != null) this.language = partial.language;
    if (partial.voiceURI != null) this.voiceURI = partial.voiceURI;
    if (partial.volume != null) this.volume = Math.max(0, Math.min(1, Number(partial.volume)));
    if (partial.rate != null) this.rate = Math.max(0.7, Math.min(1.5, Number(partial.rate)));
    if (partial.muted != null) {
      this.muted = Boolean(partial.muted);
      if (this.muted) this.stopAll();
    }
  }

  /**
   * Selects the best available voice: explicit user pick -> local exact lang -> local base lang -> any matching lang.
   */
  resolveVoice(allowRefresh = true) {
    if (allowRefresh && !this.voices.length && this.supported) {
      this._loadVoices(false);
    }
    if (!this.voices.length) return null;

    if (this.voiceURI) {
      const exact = this.voices.find(v => v.voiceURI === this.voiceURI);
      if (exact) return exact;
    }

    const target = (this.language || 'pt-PT').toLowerCase();
    const base = target.split('-')[0];

    // 1. Local exact match (e.g. pt-PT)
    let match = this.voices.find(v => v.localService && v.lang.toLowerCase() === target);
    if (match) return match;
    // 2. Local language-family match (e.g. pt-* or en-*)
    match = this.voices.find(v => v.localService && v.lang.toLowerCase().startsWith(base));
    if (match) return match;
    // 3. Any local voice when offline
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      match = this.voices.find(v => v.localService);
      if (match) return match;
    }
    // 4. Exact remote match (e.g. pt-PT before pt-BR)
    match = this.voices.find(v => v.lang.toLowerCase() === target);
    if (match) return match;
    match = this.voices.find(v => v.lang.toLowerCase().startsWith(base));
    if (match) return match;

    return this.voices[0] || null;
  }

  getDiagnostics(allowRefresh = true) {
    if (allowRefresh && !this.voices.length && this.supported) this._loadVoices(false);
    const localVoices = this.voices.filter(v => v.localService);
    const active = this.resolveVoice(false);
    return {
      supported: this.supported,
      totalVoices: this.voices.length,
      localVoiceCount: localVoices.length,
      activeVoiceName: active ? active.name : 'voz do sistema',
      activeVoiceLang: active ? active.lang : this.language,
      activeVoiceLocal: active ? Boolean(active.localService) : null,
      voices: this.voices.map(v => ({
        voiceURI: v.voiceURI,
        name: v.name,
        lang: v.lang,
        localService: Boolean(v.localService),
      })),
    };
  }

  enqueue(item) {
    const now = Date.now();
    const text = (item.text || '').trim();
    if (!text) return false;

    const priority = item.priority ?? 3;
    const dedupKey = item.dedupKey || text.toLowerCase();
    const cooldownMs = item.cooldownMs ?? 15000;

    // Suppress duplicate spoken items within cooldown
    const lastSpoken = this.recentSpoken.get(dedupKey);
    if (!item.force && lastSpoken != null && now - lastSpoken < cooldownMs) {
      return false;
    }
    // Suppress duplicate already waiting in queue
    if (this.queue.some(q => q.dedupKey === dedupKey)) {
      return false;
    }

    if (this.muted || !this.supported) {
      return false;
    }

    const entry = {
      text,
      priority,
      dedupKey,
      evidenceId: item.evidenceId ?? null,
      enqueuedAt: now,
      expiresAt: now + (item.ttlMs ?? 14000),
    };

    // Priority 1 (urgent speeding/hazard) interrupts lower-priority queued chatter
    if (priority === 1 && this.speaking) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
      this.speaking = false;
      this.queue.unshift(entry);
    } else {
      this.queue.push(entry);
      this.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
      if (this.queue.length > 4) {
        this.queue = this.queue.slice(0, 4);
      }
    }

    this._pump();
    return true;
  }

  _pump() {
    if (!this.supported || this.muted || this.speaking) return;

    const now = Date.now();
    // Drop expired entries so stale road alerts are never read late
    this.queue = this.queue.filter(q => q.expiresAt > now);
    const next = this.queue.shift();
    if (!next) return;

    try {
      const u = new SpeechSynthesisUtterance(next.text);
      const voice = this.resolveVoice();
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      } else {
        u.lang = this.language;
      }
      u.volume = this.volume;
      u.rate = this.rate;

      this.speaking = true;
      this.current = next;
      this.recentSpoken.set(next.dedupKey, Date.now());

      // Safety watchdog in case Chrome Android misses onend
      const watchdog = setTimeout(() => {
        if (this.speaking) {
          this.speaking = false;
          this._pump();
        }
      }, 12000);

      const finish = status => {
        clearTimeout(watchdog);
        this.speaking = false;
        if (this.onSpeakEvent) {
          this.onSpeakEvent({ status, text: next.text, voice: voice?.name || 'default', local: voice?.localService ?? null });
        }
        setTimeout(() => this._pump(), 250);
      };

      u.onend = () => finish('spoken');
      u.onerror = e => finish(`error:${e.error || 'unknown'}`);

      window.speechSynthesis.speak(u);
    } catch {
      this.speaking = false;
    }
  }

  /** Withdraws spoken limits whose proof is not the one in `validIds` any more, even mid-sentence. */
  retractEvidence(validIds) {
    const stale = q => q?.evidenceId != null && !validIds.includes(q.evidenceId);
    this.queue = this.queue.filter(q => !stale(q));
    if (this.speaking && stale(this.current)) {
      this.current = null;
      window.speechSynthesis.cancel(); // its onerror/onend continues with the queue
    }
  }

  stopAll() {
    this.queue = [];
    this.speaking = false;
    if (this.supported) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }
  }

  testOfflineSpeech() {
    if (!this.supported) {
      return { ok: false, message: 'Este navegador não suporta voz.' };
    }
    const diag = this.getDiagnostics();
    const isPt = (this.language || 'pt-PT').toLowerCase().startsWith('pt');
    const msg = isPt
      ? 'Teste de voz do Road Companion em português de Portugal. Os sinais de trânsito têm sempre prioridade.'
      : 'Road Companion voice test in English. Road signs always take precedence.';

    const wasMuted = this.muted;
    this.muted = false;
    this.stopAll();
    this.enqueue({
      text: msg,
      priority: 1,
      dedupKey: `test-${Date.now()}`,
      force: true,
    });
    if (wasMuted) {
      // Restore muted state after queueing test
      setTimeout(() => {
        this.muted = true;
      }, 4500);
    }

    return {
      ok: true,
      localVoice: diag.activeVoiceLocal,
      voiceName: diag.activeVoiceName,
      message: diag.activeVoiceLocal
        ? `A testar a voz offline: ${diag.activeVoiceName}`
        : diag.localVoiceCount === 0
          ? `A testar: ${diag.activeVoiceName} (sem voz offline instalada; pode não funcionar sem Internet)`
          : `A testar: ${diag.activeVoiceName}`,
    };
  }
}
