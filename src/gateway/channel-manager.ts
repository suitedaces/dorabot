import type { Config } from '../config.js';
import type { ChannelStatus } from '../channels/types.js';
import type { TgStatus } from '../channels/telegram/monitor.js';

// telegram runs as a surface over gateway events (gateway/telegram-surface.ts); this only starts,
// stops and reports it
export type TelegramRunner = {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  status: () => TgStatus;
  onStatus: (fn: (s: TgStatus) => void) => void;
  restart: () => void;
};

export type ChannelManagerOptions = {
  config: Config;
  onStatus?: (status: ChannelStatus) => void;
  telegram?: () => TelegramRunner | null;
};

type ChannelState = {
  id: string;
  running: boolean;
  connected: boolean;
  accountId: string;
  lastError: string | null;
  stop: (() => Promise<void>) | null;
};

export class ChannelManager {
  private config: Config;
  private onStatus?: (status: ChannelStatus) => void;
  private telegram?: () => TelegramRunner | null;
  private telegramListening = false;
  private channels = new Map<string, ChannelState>();

  constructor(opts: ChannelManagerOptions) {
    this.config = opts.config;
    this.onStatus = opts.onStatus;
    this.telegram = opts.telegram;
  }

  async startChannel(channelId: string): Promise<void> {
    const existing = this.channels.get(channelId);
    if (existing?.running) {
      // running but not connected: kick polling instead of doing nothing
      if (channelId === 'telegram' && !existing.connected) this.telegram?.()?.restart();
      return;
    }

    const state: ChannelState = { id: channelId, running: false, connected: false, accountId: '', lastError: null, stop: null };
    this.channels.set(channelId, state);

    try {
      if (channelId !== 'telegram') throw new Error(`Unknown channel: ${channelId}`);
      await this.startTelegram(state);
    } catch (err) {
      state.lastError = err instanceof Error ? err.message : String(err);
      state.running = false;
      this.emitStatus(state);
    }
  }

  private async startTelegram(state: ChannelState): Promise<void> {
    const tgConfig = this.config.channels?.telegram;
    if (!tgConfig?.enabled) {
      state.lastError = 'Telegram not enabled in config';
      return;
    }
    const runner = this.telegram?.();
    if (!runner) throw new Error('telegram surface not available');
    state.accountId = tgConfig.accountId || '';
    state.running = true;
    if (!this.telegramListening) {
      this.telegramListening = true;
      // status follows real polling, not the moment we asked it to start
      runner.onStatus((st) => {
        const cur = this.channels.get('telegram');
        if (!cur?.running) return;
        cur.connected = st.connected;
        cur.lastError = st.error;
        this.emitStatus(cur);
      });
    }
    await runner.start();
    const st = runner.status();
    state.connected = st.connected;
    state.lastError = st.error;
    state.stop = () => runner.stop();
    this.emitStatus(state);
  }

  async stopChannel(channelId: string): Promise<void> {
    const state = this.channels.get(channelId);
    if (!state) return;
    if (state.stop) {
      try { await state.stop(); } catch {}
    }
    state.running = false;
    state.connected = false;
    state.stop = null;
    this.emitStatus(state);
  }

  async startAll(): Promise<void> {
    if (this.config.channels?.telegram?.enabled) await this.startChannel('telegram');
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled(Array.from(this.channels.keys()).map(id => this.stopChannel(id)));
  }

  getStatuses(): ChannelStatus[] {
    return Array.from(this.channels.values()).map(s => ({
      channel: s.id,
      accountId: s.accountId,
      running: s.running,
      connected: s.connected,
      lastConnectedAt: s.connected ? Date.now() : null,
      lastError: s.lastError,
    }));
  }

  private emitStatus(state: ChannelState): void {
    this.onStatus?.({
      channel: state.id,
      accountId: state.accountId,
      running: state.running,
      connected: state.connected,
      lastConnectedAt: state.connected ? Date.now() : null,
      lastError: state.lastError,
    });
  }
}
