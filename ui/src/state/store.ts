import { batch, computed, signal } from '@preact/signals';
import { busApi } from '../api/client';
import { buildHashRoute, parseHashRoute, sortRoomsByActivity } from '../domain/selectors';
import type {
  AppRoute,
  AsyncStatus,
  ConfigExplainRow,
  ConnectionState,
  DoctorReport,
  ExtensionDetailPayload,
  ExtensionLogsPayload,
  NatsTopology,
  NavTab,
  SelectionTarget,
  ThemePreference,
  TraceScope,
  UiSnapshot,
} from '../domain/types';

/**
 * GoF Observer (Signals Store):
 * Holds fine-grained reactive state for the entire app.
 * Pages bind signals; atoms/molecules/organisms remain strictly presentational.
 */

const THEME_KEY = 'agent-bus.ui.theme';

export const snapshotSignal = signal<UiSnapshot | null>(null);
export const loadStatusSignal = signal<AsyncStatus>('loading');
export const loadErrorSignal = signal<string | null>(null);
export const connectionSignal = signal<ConnectionState>({
  status: 'connecting',
  attempt: 0,
  reason: null,
});

export const routeSignal = signal<AppRoute>(
  typeof window !== 'undefined' ? parseHashRoute(window.location.hash) : parseHashRoute('#/trace'),
);

export const themeSignal = signal<ThemePreference>(readStoredTheme());
export const railOpenSignal = signal<boolean>(false);
export const paletteOpenSignal = signal<boolean>(false);
export const actionErrorSignal = signal<string | null>(null);
export const composerNoticesSignal = signal<readonly string[]>([]);
export const replyTargetIdSignal = signal<string | null>(null);

// On-demand domain resources (Health + Extension inspector)
export const doctorStateSignal = signal<{ status: AsyncStatus; data: DoctorReport | null; error: string | null }>({
  status: 'ready',
  data: null,
  error: null,
});

export const configStateSignal = signal<{ status: AsyncStatus; data: readonly ConfigExplainRow[]; error: string | null }>({
  status: 'loading',
  data: [],
  error: null,
});

export const topologyStateSignal = signal<{ status: AsyncStatus; data: NatsTopology | null; error: string | null }>({
  status: 'loading',
  data: null,
  error: null,
});

export const extensionDetailSignal = signal<{
  status: AsyncStatus;
  data: ExtensionDetailPayload | null;
  error: string | null;
}>({
  status: 'loading',
  data: null,
  error: null,
});

export const extensionLogsSignal = signal<{
  name: string | null;
  status: AsyncStatus;
  data: ExtensionLogsPayload | null;
  error: string | null;
}>({
  name: null,
  status: 'ready',
  data: null,
  error: null,
});

export const modeSignal = computed(() => snapshotSignal.value?.mode ?? 'readonly');
export const actingOperatorSignal = computed(() => snapshotSignal.value?.actingOperator ?? null);

function readStoredTheme(): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw = window.localStorage.getItem(THEME_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'system') return raw;
  } catch {
    // storage disabled
  }
  return 'system';
}

export function resolveEffectiveTheme(pref: ThemePreference): 'dark' | 'light' {
  if (pref === 'dark' || pref === 'light') return pref;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function applyTheme(pref: ThemePreference): void {
  themeSignal.value = pref;
  if (typeof document !== 'undefined') {
    const resolved = resolveEffectiveTheme(pref);
    if (resolved === 'light') {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_KEY, pref);
    } catch {
      // ignore storage errors
    }
  }
}

export function navigate(next: Partial<AppRoute>): void {
  const cur = routeSignal.value;
  const merged: AppRoute = {
    tab: next.tab ?? cur.tab,
    trace: next.trace ?? cur.trace,
    selection: next.selection !== undefined ? next.selection : cur.selection,
    params: next.params ?? cur.params,
  };
  const hash = buildHashRoute(merged);
  routeSignal.value = merged;
  railOpenSignal.value = false;
  if (typeof window !== 'undefined' && window.location.hash !== hash) {
    window.history.pushState(null, '', hash);
  }
}

export function navigateTab(tab: NavTab): void {
  composerNoticesSignal.value = [];
  if (tab === 'trace') {
    const snap = snapshotSignal.value;
    const cur = routeSignal.value;
    if (snap && !snap.status.identity) {
      const ordered = sortRoomsByActivity(snap.rooms, snap.envelopes);
      const firstOpen = ordered.find((r) => r.state === 'open') ?? ordered[0];
      if (firstOpen && (cur.trace.kind === 'inbox' || cur.trace.kind === 'requests' || cur.trace.kind === 'timeouts')) {
        navigate({ tab, trace: { kind: 'room', name: firstOpen.name }, selection: null, params: {} });
        return;
      }
    }
  }
  navigate({ tab, selection: null, params: {} });
}

function applyIncomingSnapshot(snap: UiSnapshot): void {
  batch(() => {
    snapshotSignal.value = snap;
    loadStatusSignal.value = 'ready';
    loadErrorSignal.value = null;
    if (snap.doctor) {
      doctorStateSignal.value = { status: 'ready', data: snap.doctor, error: null };
    }
    // R1: Passive readonly bridge without identity has no mailbox; land on first room.
    const cur = routeSignal.value;
    if (
      !snap.status.identity &&
      cur.tab === 'trace' &&
      (cur.trace.kind === 'inbox' || cur.trace.kind === 'requests' || cur.trace.kind === 'timeouts')
    ) {
      const ordered = sortRoomsByActivity(snap.rooms, snap.envelopes);
      const firstRoom = ordered.find((r) => r.state === 'open') ?? ordered[0];
      if (firstRoom) {
        const nextRoute: AppRoute = { ...cur, trace: { kind: 'room', name: firstRoom.name } };
        routeSignal.value = nextRoute;
        if (typeof window !== 'undefined') {
          window.history.replaceState(null, '', buildHashRoute(nextRoute));
        }
      }
    }
  });
}

export function navigateTrace(trace: TraceScope): void {
  composerNoticesSignal.value = [];
  navigate({ tab: 'trace', trace, selection: null });
}

export function selectItem(selection: SelectionTarget | null): void {
  navigate({ selection });
}

export function setQueryParam(key: string, value: string): void {
  if (key === 'thread') {
    composerNoticesSignal.value = [];
  }
  const nextParams: Record<string, string> = { ...routeSignal.value.params };
  if (value === '') {
    delete nextParams[key];
  } else {
    nextParams[key] = value;
  }
  navigate({ params: nextParams });
}

export async function refreshSnapshot(): Promise<void> {
  loadStatusSignal.value = snapshotSignal.value ? 'ready' : 'loading';
  try {
    const snap = await busApi.getSnapshot();
    applyIncomingSnapshot(snap);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    batch(() => {
      loadStatusSignal.value = 'error';
      loadErrorSignal.value = msg;
    });
  }
}

let archivedFetchPromise: Promise<void> | null = null;
export async function loadArchivedRooms(): Promise<void> {
  if (archivedFetchPromise) return archivedFetchPromise;
  archivedFetchPromise = busApi
    .getArchivedRooms()
    .then((archived) => {
      const snap = snapshotSignal.value;
      if (!snap || archived.length === 0) return;
      const byName = new Map(snap.rooms.map((r) => [r.name, r]));
      for (const room of archived) {
        byName.set(room.name, room);
      }
      const merged = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
      snapshotSignal.value = {
        ...snap,
        rooms: merged,
        archivedRoomsCount: Math.max(snap.archivedRoomsCount, merged.filter((r) => r.state === 'archived').length),
      };
    })
    .catch(() => {
      archivedFetchPromise = null;
    });
  return archivedFetchPromise;
}

export async function loadDoctor(offline = false): Promise<void> {
  doctorStateSignal.value = { ...doctorStateSignal.value, status: 'loading', error: null };
  try {
    const report = await busApi.getDoctor(offline);
    doctorStateSignal.value = { status: 'ready', data: report, error: null };
  } catch (err: unknown) {
    doctorStateSignal.value = {
      ...doctorStateSignal.value,
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadConfigAndTopology(): Promise<void> {
  configStateSignal.value = { ...configStateSignal.value, status: 'loading', error: null };
  topologyStateSignal.value = { ...topologyStateSignal.value, status: 'loading', error: null };
  const [cfgRes, topoRes] = await Promise.allSettled([
    busApi.getConfigExplain(),
    busApi.getNatsTopology(),
  ]);
  if (cfgRes.status === 'fulfilled') {
    configStateSignal.value = { status: 'ready', data: cfgRes.value, error: null };
  } else {
    configStateSignal.value = {
      status: 'error',
      data: [],
      error: cfgRes.reason instanceof Error ? cfgRes.reason.message : String(cfgRes.reason),
    };
  }
  if (topoRes.status === 'fulfilled') {
    topologyStateSignal.value = { status: 'ready', data: topoRes.value, error: null };
  } else {
    topologyStateSignal.value = {
      status: 'error',
      data: null,
      error: topoRes.reason instanceof Error ? topoRes.reason.message : String(topoRes.reason),
    };
  }
}

export async function loadExtensionDetail(name: string): Promise<void> {
  extensionDetailSignal.value = { status: 'loading', data: null, error: null };
  try {
    const detail = await busApi.getExtensionDetail(name);
    extensionDetailSignal.value = { status: 'ready', data: detail, error: null };
  } catch (err: unknown) {
    extensionDetailSignal.value = {
      status: 'error',
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadExtensionLogs(name: string): Promise<void> {
  extensionLogsSignal.value = { name, status: 'loading', data: null, error: null };
  try {
    const logs = await busApi.getExtensionLogs(name);
    if (extensionLogsSignal.value.name !== name) return;
    extensionLogsSignal.value = { name, status: 'ready', data: logs, error: null };
  } catch (err: unknown) {
    if (extensionLogsSignal.value.name !== name) return;
    extensionLogsSignal.value = {
      name,
      status: 'error',
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resetExtensionLogs(): void {
  extensionLogsSignal.value = { name: null, status: 'ready', data: null, error: null };
}

export async function runOperatorAction(
  action: string,
  payload: Readonly<Record<string, unknown>> = {},
): Promise<boolean> {
  actionErrorSignal.value = null;
  const isCompose = action === 'send' || action === 'reply';
  if (isCompose) {
    composerNoticesSignal.value = [];
  }
  try {
    const res = await busApi.executeAction<Record<string, unknown> | undefined>(action, payload);
    if (isCompose && res && Array.isArray(res['notices'])) {
      const notices = res['notices'].filter(
        (n): n is string => typeof n === 'string' && n.trim().length > 0,
      );
      composerNoticesSignal.value = notices;
    }
    return true;
  } catch (err: unknown) {
    actionErrorSignal.value = err instanceof Error ? err.message : String(err);
    return false;
  }
}

export function startStoreLifecycle(): () => void {
  applyTheme(themeSignal.value);

  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)')
      : null;
  const onMediaChange = (): void => {
    if (themeSignal.value === 'system') applyTheme('system');
  };
  mq?.addEventListener('change', onMediaChange);

  const onHashChange = (): void => {
    routeSignal.value = parseHashRoute(window.location.hash);
  };
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onHashChange);

  const onKeyDown = (e: KeyboardEvent): void => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      paletteOpenSignal.value = !paletteOpenSignal.value;
    } else if (e.key === 'Escape') {
      if (paletteOpenSignal.value) {
        paletteOpenSignal.value = false;
      } else if (routeSignal.value.selection) {
        selectItem(null);
      } else if (railOpenSignal.value) {
        railOpenSignal.value = false;
      }
    }
  };
  window.addEventListener('keydown', onKeyDown);

  void refreshSnapshot();

  const stopStream = busApi.connectStream({
    onSnapshot(snap) {
      applyIncomingSnapshot(snap);
    },
    onStateChange(status, attempt, reason) {
      connectionSignal.value = { status, attempt, reason };
    },
  });

  // Operator viewing presence heartbeat (operator mode only, active room + visible tab)
  const sendPresence = (clear: boolean, keepalive = false): void => {
    if (modeSignal.value !== 'operator') return;
    const r = routeSignal.value;
    const roomName = !clear && r.tab === 'trace' && r.trace.kind === 'room' ? r.trace.name : '';
    const payload = roomName
      ? { presence: 'viewing', viewing_room: roomName }
      : { clear_viewing: true, presence: 'active' };
    void busApi.executeAction('presence', payload, keepalive).catch(() => {});
  };

  const presenceTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      sendPresence(false);
    }
  }, 25000);

  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') {
      sendPresence(true, true);
    } else {
      sendPresence(false);
    }
  };
  const onPageHide = (): void => {
    sendPresence(true, true);
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);

  return () => {
    stopStream();
    clearInterval(presenceTimer);
    mq?.removeEventListener('change', onMediaChange);
    window.removeEventListener('hashchange', onHashChange);
    window.removeEventListener('popstate', onHashChange);
    window.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
  };
}
