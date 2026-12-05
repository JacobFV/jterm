/**
 * The window: a tab strip that doubles as the titlebar, and every tab's panes
 * stacked underneath it.
 *
 * Two things here are worth knowing before changing anything:
 *
 *   - **Nothing renders until the snapshot has been read.** Panes create real
 *     resources on mount — a shell, a webview — so rendering a default
 *     workspace first and replacing it a moment later would spawn processes
 *     only to abandon them. `loaded` gates the whole tree.
 *   - **Every tab stays mounted.** Switching tabs changes `visibility`, not
 *     what exists. A backgrounded shell keeps running, keeps its scrollback,
 *     and keeps its size — see `PaneGrid` for why the size in particular
 *     matters.
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { AmbientBackdrop } from "@/components/shell/AmbientBackdrop";
import { Sidebar } from "@/components/shell/Sidebar";
import { agentPaneId } from "@/components/shell/SidebarAgent";
import type { PaneMenuActions } from "@/components/shell/PaneMenu";
import { ResizeHandles } from "@/components/shell/ResizeHandles";
import { TabStrip } from "@/components/shell/TabStrip";
import { HistorySearch } from "@/components/shell/HistorySearch";
import { SetupDialog } from "@/components/shell/SetupDialog";
import { TmuxSessions } from "@/components/shell/TmuxSessions";
import { RemoteHosts } from "@/components/shell/RemoteHosts";
import {
  ControlSessionsProvider,
  controlKeyOf,
  controlKeysOfTab,
  type ControlSessionsValue,
  type LostSession,
} from "@/components/shell/ControlSessions";
import { retryDelayMs, splitKey } from "@/lib/remote";
import { mirrorTabs, peerTabPrefix } from "@/lib/peer";
import { isPeerTabId } from "@/lib/tmuxControl";
import { WindowFrame } from "@/components/shell/WindowFrame";
import {
  Workspace as PaneWorkspace,
  type TabDrag,
  type TabDropTarget,
} from "@/components/shell/Workspace";
import { resolveTheme, setTabTheme } from "@/lib/appearance";
import { readClipboard, saveClipboardImage, writeClipboard } from "@/lib/clipboard";
import {
  SESSION_IMPORTED_EVENT,
  TMUX_CLOSED_EVENT,
  TMUX_FAILED_EVENT,
  TMUX_LOST_EVENT,
  ssh as sshApi,
  type TmuxFailure,
  TMUX_WINDOWS_EVENT,
  dialog,
  fs,
  history as historyApi,
  listen,
  scrollback as scrollbackApi,
  session,
  tmuxControl,
  MCP_REQUEST_EVENT,
  mcp,
  pty,
  type McpRequest,
} from "@/lib/ipc";
import { callTool, handleRequest, type ToolContext } from "@/lib/mcp";
import { dropClientPosition, formatDroppedPaths } from "@/lib/fileDrop";
import { kindForPath } from "@/lib/filetypes";
import { resolve, type ActionId } from "@/lib/keymap";
import { isWindows } from "@/lib/platform";
import { resumeLine } from "@/lib/programs";
import { rememberFile, rememberPane, type Recent } from "@/lib/recents";
import {
  configurePersistence,
  flushPersistence,
  installFlushTriggers,
  markDirty,
} from "@/lib/persist";
import { openSettingsWindow } from "@/lib/settingsWindow";
import { isTauri } from "@/lib/tauri";
import { startUpdateChecks } from "@/lib/updates";
import { terminalHandle } from "@/lib/terminals";
import { shouldOfferSetup } from "@/lib/setup";
import { cn, newId } from "@/lib/utils";
import { isTmuxAction, runControlAction, runTmuxAction, tmuxAvailable } from "@/lib/tmux";
import type { TmuxSessionShape } from "@/lib/tmuxControl";
import { useSettings } from "@/lib/useSettings";
import {
  announceReady,
  currentWindowLabel,
  isMainWindow,
  onPaneHandover,
  openWorkspaceWindow,
  restoreWorkspaceWindow,
  sendPaneToWindow,
} from "@/lib/windows";
import { disposePane } from "@/panes/registry";
import { dropContent, getContent, loadContent, onContentChange, snapshotContent, updateContent } from "@/state/content";
import { decode, encode, type Snapshot } from "@/state/snapshot";
import { getSettings, stepFontSize, type FileOpenTarget } from "@/state/settings";
import { type Direction, splitPlacement } from "@/state/tree";
import {
  type PaneKind,
  type PaneState,
  type Tab,
  type Workspace,
  activeTab,
  allPanes,
  emptyWorkspace,
  locatePane,
  paneLabel,
  reduce,
  tabLabel,
  themeOf,
} from "@/state/workspace";

function livePaneIds(workspace: Workspace): string[] {
  // Pop-ups included, or the scrollback and history of a pane that happens to
  // be floating would be pruned out from under a pane that is still open.
  return allPanes(workspace).map((pane) => pane.id);
}

/** A tab drawn from tmux control mode, whose processes belong to tmux. */
function controlSessionOf(tab: Tab): string | null {
  for (const pane of Object.values(tab.panes)) {
    if (pane.kind === "terminal" && pane.tmuxPane !== undefined && pane.tmux) return pane.tmux;
  }
  return null;
}

interface ImportPlan {
  workspace: Workspace;
  panesToDispose: PaneState[];
  controlSessionsToAttach: string[];
  controlSessionsToDetach: string[];
}

/**
 * Work out what an imported snapshot replaces without treating control-mode
 * panes as ordinary terminals. Their ptys belong to the shared control client,
 * and disposing one as a normal pane could end a tmux session it does not own.
 */
export function planSessionImport(current: Workspace, restored: Snapshot): ImportPlan {
  const wanted = new Set(restored.controlSessions);
  const currentControlSessions = new Set<string>();
  const keptControlTabs: Tab[] = [];
  const panesToDispose: PaneState[] = [];

  for (const tab of current.tabs) {
    const controlSession = controlSessionOf(tab);
    if (controlSession === null) {
      panesToDispose.push(...Object.values(tab.panes));
      continue;
    }
    currentControlSessions.add(controlSession);
    if (wanted.has(controlSession)) keptControlTabs.push(tab);
  }

  return {
    workspace: {
      ...restored.workspace,
      // A session already attached in control mode will not emit its shape a
      // second time when asked to attach, so retain those live tabs verbatim.
      tabs: [...restored.workspace.tabs, ...keptControlTabs],
    },
    panesToDispose,
    controlSessionsToAttach: restored.controlSessions.filter(
      (name) => !currentControlSessions.has(name),
    ),
    controlSessionsToDetach: [...currentControlSessions].filter((name) => !wanted.has(name)),
  };
}

interface ImportActions {
  dispose: (pane: PaneState, preservePersistedData: boolean) => Promise<void>;
  detachControl: (session: string) => Promise<void>;
  load: (snapshot: Snapshot) => void;
  restore: (workspace: Workspace) => void;
  remount: () => void;
  attachControl: (sessions: string[]) => void;
}

/** Complete teardown before a replacement pane can mount against a reused id. */
export async function applySessionImport(
  plan: ImportPlan,
  restored: Snapshot,
  actions: ImportActions,
): Promise<void> {
  const importedPaneIds = new Set(livePaneIds(restored.workspace));
  const results = await Promise.allSettled([
    ...plan.panesToDispose.map((pane) => actions.dispose(pane, importedPaneIds.has(pane.id))),
    ...plan.controlSessionsToDetach.map((name) => actions.detachControl(name)),
  ]);
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
  actions.load(restored);
  actions.remount();
  actions.restore(plan.workspace);
  actions.attachControl(plan.controlSessionsToAttach);
}

/** A rejecting import is reported but cannot poison every import behind it. */
export function createImportQueue(
  reportFailure: (error: unknown) => Promise<void>,
): (task: () => Promise<void>) => Promise<void> {
  let tail = Promise.resolve();
  return (task) => {
    tail = tail.then(task).catch(async (error: unknown) => {
      try {
        await reportFailure(error);
      } catch (reportError) {
        // Reporting is best-effort, but neither failure may become an unhandled
        // rejection or prevent the next queued import from being attempted.
        console.error("[jterm] could not report session import failure", reportError);
      }
    });
    return tail;
  };
}

interface CloseRequestEvent {
  preventDefault: () => void;
}

interface CloseableWindow {
  destroy: () => Promise<void>;
}

/**
 * Build the one-at-a-time close transaction used by Tauri's window event.
 *
 * `forget` is what makes an extra window's snapshot go away when the window
 * does. It is deliberately not offered for the main window: that file is the
 * app's own restore point and closing it is how you quit, so the asymmetry is
 * the same one tmux sessions get — what comes back after a restart is exactly
 * what was never closed on purpose.
 */
export function createCloseRequestHandler(
  win: CloseableWindow,
  getWorkspace: () => Workspace,
  forget: () => Promise<void> = async () => {},
): (event: CloseRequestEvent) => Promise<void> {
  let closing = false;
  return async (event) => {
    // Tauri cannot await this callback before closing. Hold the window for both
    // the prompt and the final persistence write, including the no-prompt path.
    event.preventDefault();
    if (closing) return;
    closing = true;

    try {
      // Every pane in the window, floating ones included: an unsaved note on
      // the rail is exactly as unsaved as one in a tab.
      const unsaved = allPanes(getWorkspace()).filter(
        (pane) => pane.kind === "notepad" && pane.dirty,
      );
      if (unsaved.length > 0) {
        const names = unsaved.map((pane) => paneLabel(pane)).join(", ");
        const leave = await dialog.confirm(
          `${names} ${unsaved.length === 1 ? "has" : "have"} unsaved changes. Close jterm anyway?`,
          "Unsaved changes",
        );
        if (!leave) return;
      }

      await flushPersistence();
      // After the flush, so a window that fails to be forgotten still has a
      // snapshot worth reopening rather than a stale one.
      await forget();
      await win.destroy();
    } finally {
      // A cancelled prompt or failed flush leaves the window usable and lets a
      // later close request retry. destroy() itself does not request closure.
      closing = false;
    }
  };
}

export function App() {
  const initialRef = useRef<Workspace>(emptyWorkspace());
  const [workspace, dispatch] = useReducer(reduce, initialRef.current);
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [sidebarRoot, setSidebarRoot] = useState<string | null>(null);
  const settings = useSettings();

  // Whether this machine has tmux at all, which is what decides if the feature
  // is offered rather than merely failing when reached. Asked once; the answer
  // cannot usefully change while the window is open.
  const [hasTmux, setHasTmux] = useState(false);
  const [pickingSession, setPickingSession] = useState(false);
  const [pickingRemote, setPickingRemote] = useState(false);
  const [searchingHistory, setSearchingHistory] = useState(false);
  // Asked once, and only so the history list can print `~/src` rather than the
  // whole path. A failure here costs the abbreviation and nothing else.
  const [home, setHome] = useState<string | null>(null);
  useEffect(() => {
    void fs.home().then(setHome).catch(() => setHome(null));
  }, []);
  useEffect(() => {
    void tmuxAvailable().then(setHasTmux);
  }, []);

  // The welcome dialog, read straight off the setting rather than kept as
  // state: finishing it writes the version down and that alone closes it, and
  // Settings' "Run setup again" clears it and that alone opens it here — from
  // the other window, with nothing to wire between the two. Only in the main
  // window, so a second workspace window does not greet anyone twice.
  const settingUp = isMainWindow() && shouldOfferSetup(settings.setupSeen);

  /**
   * A tab with `command` typed at its prompt and left there. The same mechanism
   * as reopening a closed pane — the draft is put where the new pane will look
   * for it, which is why the id is minted here.
   */
  const openTyped = useCallback((command: string) => {
    const id = newId();
    updateContent(id, { draft: command });
    dispatch({ type: "tab/open", kind: "terminal", seed: { id } as Partial<PaneState> });
  }, []);

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  /**
   * The tab on screen, and the theme the window is therefore wearing.
   *
   * This is what makes a tab-level theme worth having rather than a per-pane
   * one with extra steps: the choice reaches the titlebar, the file tree and
   * the menus as well as the panes, so moving between tabs is a change of
   * scenery and not a patch of colour in the middle of the window. The panes
   * dress themselves — see `Workspace` — so what this is really for is
   * everything that is not a pane.
   */
  const front = activeTab(workspace);
  const windowTheme = themeOf(settings.theme, front);
  useEffect(() => {
    setTabTheme(front?.theme);
  }, [front?.theme]);

  /**
   * Name the window after what is in it.
   *
   * It was "jterm" and nothing else until there could be more than one window,
   * at which point the title stopped being decoration: it is what the desktop's
   * window list shows, and what jterm's own "move this pane to…" menu has to
   * tell two windows apart by.
   */
  const windowName = front ? tabLabel(front) : "jterm";
  useEffect(() => {
    const title = windowName === "jterm" ? "jterm" : `${windowName} — jterm`;
    document.title = title;
    if (!isTauri()) return;
    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setTitle(title);
    })();
  }, [windowName]);

  /* ── Restore ──────────────────────────────────────────────────────── */

  useEffect(() => {
    void (async () => {
      const snapshot = decode(await session.load());
      if (snapshot) {
        // Contents are loaded before the workspace, so the panes about to mount
        // find their draft and their text already in place.
        loadContent(snapshot.content);
        dispatch({ type: "restore", workspace: snapshot.workspace });
      }
      setLoaded(true);
      // Other windows can hand panes over as soon as this one is listening,
      // and a window opened *in order* to receive one is waiting on this.
      void announceReady();
      if (snapshot) {
        reattachRef.current(snapshot.controlSessions);
        // Mirrored windows come back from their peers, as control tabs come
        // back from tmux — see `lib/peer.ts`.
        for (const host of snapshot.peers) void mirrorPeerRef.current(host);
      }

      // Pruning and reopening are the main window's alone. Every window would
      // otherwise prune against its own panes and delete the scrollback of
      // every pane in every other window — and every window would reopen every
      // other, forever.
      if (!isMainWindow()) return;

      const others = await session.windows();
      const live = [
        ...livePaneIds(snapshot?.workspace ?? initialRef.current),
        // The panes of the windows about to be reopened. Read off disk rather
        // than waited for: those windows do not exist yet, and their logs must
        // survive until they do.
        ...(
          await Promise.all(
            others.map(async (label) => {
              const other = decode(await session.loadWindow(label));
              return other === null ? [] : livePaneIds(other.workspace);
            }),
          )
        ).flat(),
      ];

      // Anything on disk or in the window belonging to a pane that no longer
      // exists is from a session that ended badly. Nothing else will clean it.
      //
      // Control-mode panes are exempt: their tabs are rebuilt from tmux a
      // moment from now, and pruning on the strength of a snapshot that
      // deliberately does not mention them would delete the logs of panes that
      // are about to come back.
      void scrollbackApi.prune(live);
      void historyApi.prune(live);

      for (const label of others) void restoreWorkspaceWindow(label);
    })();
  }, []);

  /**
   * A pane handed over by another window.
   *
   * Its content is installed before the pane is, so the terminal that is about
   * to mount finds its draft where it expects it — the same order the restore
   * above uses, for the same reason. Nothing is spawned: `TerminalPane` will
   * find the shell still running and adopt it. See `lib/windows`.
   */
  useEffect(
    () =>
      onPaneHandover(({ pane, content, as }) => {
        if (content.draft !== undefined || content.text !== undefined) {
          updateContent(pane.id, content);
        }
        dispatch({ type: "pane/adopt", pane, as });
      }),
    [],
  );

  /**
   * A session imported from the settings window.
   *
   * The import itself happens over there — it is a file operation, and that is
   * where the file controls are. But the workspace it replaces lives here, so
   * the settings window announces the restored snapshot rather than trying to
   * apply it, and this is the window that acts on it.
   */
  // Checking for a new version is one loop for the whole app, not one per
  // window: every window hears what it finds through the backend's event.
  useEffect(() => (isMainWindow() ? startUpdateChecks() : undefined), []);

  useEffect(() => {
    let stop: (() => void) | null = null;
    let disposed = false;
    const queueImport = createImportQueue(async (error) => {
      console.error("[jterm] session import failed during teardown", error);
      await dialog.notify(
        `The imported session could not replace the current workspace: ${String(error)}`,
        "Session import failed",
      );
    });
    void listen<string>(SESSION_IMPORTED_EVENT, (snapshot) => {
      // The event reaches every window; an import replaces *the* session, and
      // the main window is the one whose snapshot that means. Without this,
      // three windows would each build the same tabs from it.
      if (!isMainWindow()) return;
      const restored = decode(snapshot);
      if (!restored) return;
      // Events can arrive again while teardown is in flight. Serialize them so
      // each import plans against the workspace installed by the previous one.
      void queueImport(async () => {
        const plan = planSessionImport(workspaceRef.current, restored);
        await applySessionImport(plan, restored, {
          dispose: (pane, preservePersistedData) =>
            disposePane(pane, { preservePersistedData }),
          detachControl: (name) => tmuxControl.detach(name),
          load: (next) => loadContent(next.content),
          // Force every pane component through cleanup even when an imported
          // pane happens to reuse an existing id.
          remount: () => setWorkspaceGeneration((generation) => generation + 1),
          restore: (next) => dispatch({ type: "restore", workspace: next }),
          attachControl: (sessions) => reattachRef.current(sessions),
        });
      });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  /* ── Control-mode sessions ────────────────────────────────────────── */

  /**
   * tmux describing itself, turned into tabs.
   *
   * The whole of control mode's structure arrives here. tmux is the authority
   * on which windows exist and how their panes are arranged, so this listens
   * rather than asks, and the reducer replaces those tabs' trees outright. Tab
   * and pane ids are derived from tmux's own, which is what keeps a layout
   * change from remounting the terminals inside it — see `lib/tmuxControl.ts`.
   */
  useEffect(() => {
    const stops: (() => void)[] = [];
    let disposed = false;
    const keep = (unlisten: () => void) => {
      if (disposed) unlisten();
      else stops.push(unlisten);
    };

    void listen<TmuxSessionShape>(TMUX_WINDOWS_EVENT, (shape) => {
      dispatch({ type: "tmux/sync", session: shape.session, windows: shape.windows });
    }).then(keep);

    // Detached, killed, or the client died — all the same from here, and none
    // of them are a reason to end anything inside the session.
    // Only logged here: the remote-host panel shows the reason when it is the
    // one that asked, and a reattach on launch that fails simply has no tabs.
    void listen<TmuxFailure>(TMUX_FAILED_EVENT, (failed) => {
      console.warn(`[jterm] tmux session ${failed.session} did not start: ${failed.message}`);
    }).then(keep);

    void listen<string>(TMUX_CLOSED_EVENT, (name) => {
      dispatch({ type: "tmux/closed", session: name });
    }).then(keep);

    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, []);

  /* ── Remote sessions whose connection dropped ─────────────────────── */

  /**
   * Sessions on another machine that jterm has lost the link to, and is
   * getting back.
   *
   * On a phone hotspot the link goes every few minutes, and closing the tabs
   * each time — which is what a session that *ended* does — would throw away
   * where everything was for the sake of a few seconds' outage. So the tabs
   * stay, covered and marked as disconnected (see `ControlSessions`), and this
   * keeps trying: quickly at first, then every half a minute, and at once when
   * the OS says the network is back. Panes come back with the same ids, so
   * nothing is remounted; the backend repaints their screens.
   *
   * One check before each attempt keeps it honest. A host that answers and no
   * longer has the session means the session ended while jterm was away, and
   * its tabs go then, as they would have if jterm had been there to see it.
   * Attaching blind would instead *create* an empty session under the old name
   * (`new-session -A`), which would look like a reconnect and be nothing of
   * the kind.
   */
  const [lost, setLost] = useState<ReadonlyMap<string, LostSession>>(new Map());
  const lostRef = useRef(lost);
  lostRef.current = lost;
  const attemptsRef = useRef(new Map<string, number>());
  const retryTimersRef = useRef(new Map<string, number>());

  const forgetLost = useCallback((key: string) => {
    const timer = retryTimersRef.current.get(key);
    if (timer !== undefined) window.clearTimeout(timer);
    retryTimersRef.current.delete(key);
    attemptsRef.current.delete(key);
    setLost((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }, []);

  const markLost = useCallback((key: string, state: LostSession) => {
    setLost((current) => new Map(current).set(key, state));
  }, []);

  // Through a ref, because scheduling and attempting call each other.
  const attemptRef = useRef<(key: string) => void>(() => {});

  const scheduleRetry = useCallback(
    (key: string) => {
      const attempt = (attemptsRef.current.get(key) ?? 0) + 1;
      attemptsRef.current.set(key, attempt);
      const delay = retryDelayMs(attempt);
      const previous = retryTimersRef.current.get(key);
      if (previous !== undefined) window.clearTimeout(previous);
      retryTimersRef.current.set(
        key,
        window.setTimeout(() => attemptRef.current(key), delay),
      );
      markLost(key, { retryAt: Date.now() + delay, trying: false });
    },
    [markLost],
  );

  attemptRef.current = (key: string) => {
    const state = lostRef.current.get(key);
    if (!state || state.trying) return;
    const timer = retryTimersRef.current.get(key);
    if (timer !== undefined) window.clearTimeout(timer);
    retryTimersRef.current.delete(key);
    markLost(key, { ...state, trying: true });

    const { host, name } = splitKey(key);
    if (host === null) return;
    sshApi.tmuxSessions(host).then(
      (listing) => {
        if (!lostRef.current.has(key)) return;
        if (!listing.sessions.some((session) => session.name === name)) {
          // Reachable, and the session is gone: it ended while we were away.
          void tmuxControl.detach(key);
          dispatch({ type: "tmux/closed", session: key });
          forgetLost(key);
          return;
        }
        // The outcome arrives as an event: the session's shape on success,
        // `tmux://lost` again on failure. Both are handled below.
        void tmuxControl.attach(key, 80, 24).catch(() => scheduleRetry(key));
      },
      () => {
        if (lostRef.current.has(key)) scheduleRetry(key);
      },
    );
  };

  useEffect(() => {
    const stops: (() => void)[] = [];
    let disposed = false;
    const keep = (unlisten: () => void) => {
      if (disposed) unlisten();
      else stops.push(unlisten);
    };

    void listen<string>(TMUX_LOST_EVENT, (key) => {
      const shown =
        workspaceRef.current.tabs.some((tab) => controlKeysOfTab(tab).includes(key)) ||
        workspaceRef.current.popups.some((popup) => controlKeyOf(popup.pane) === key);
      if (shown) {
        scheduleRetry(key);
        return;
      }
      // Nothing on screen to keep — a first connection that never got as far
      // as a window. That is a failure to connect, not a lost connection, and
      // the panel that asked for it says so.
      void tmuxControl.detach(key);
      dispatch({ type: "tmux/closed", session: key });
      forgetLost(key);
    }).then(keep);

    void listen<TmuxSessionShape>(TMUX_WINDOWS_EVENT, (shape) => {
      if (lostRef.current.has(shape.session)) forgetLost(shape.session);
    }).then(keep);

    // The network coming back is the best moment to try, and the OS says when.
    const onOnline = () => {
      for (const key of lostRef.current.keys()) attemptRef.current(key);
    };
    window.addEventListener("online", onOnline);

    return () => {
      disposed = true;
      for (const stop of stops) stop();
      window.removeEventListener("online", onOnline);
    };
  }, [scheduleRetry, forgetLost]);

  // A lost session whose last tab was closed is given up on, here and in the
  // backend, which is otherwise still holding its routes for it.
  useEffect(() => {
    for (const key of lost.keys()) {
      const shown =
        workspace.tabs.some((tab) => controlKeysOfTab(tab).includes(key)) ||
        workspace.popups.some((popup) => controlKeyOf(popup.pane) === key);
      if (!shown) {
        void tmuxControl.detach(key);
        forgetLost(key);
      }
    }
  }, [workspace.tabs, workspace.popups, lost, forgetLost]);

  const controlSessions = useMemo<ControlSessionsValue>(
    () => ({
      lost,
      reconnect: (key) => attemptRef.current(key),
      detach: (key) => {
        // Not put back by the next read of a peer's layout — see `mirrorPeer`.
        skippedRef.current.add(key);
        void tmuxControl.detach(key);
        if (lostRef.current.has(key)) {
          // No client to answer with `%exit`, so the tabs are closed here.
          dispatch({ type: "tmux/closed", session: key });
          forgetLost(key);
        }
      },
    }),
    [lost, forgetLost],
  );
  const controlSessionsRef = useRef(controlSessions);
  controlSessionsRef.current = controlSessions;

  /* ── Another jterm's window, mirrored ─────────────────────────────── */

  /**
   * Sessions tmux has described to this window, which is when their panes can
   * be drawn: before that a pane has no route, comes up blank and swallows
   * whatever is typed into it.
   */
  const describedRef = useRef(new Set<string>());
  useEffect(() => {
    const stops: (() => void)[] = [];
    let disposed = false;
    const keep = (unlisten: () => void) => (disposed ? unlisten() : stops.push(unlisten));
    void listen<TmuxSessionShape>(TMUX_WINDOWS_EVENT, (shape) => {
      describedRef.current.add(shape.session);
    }).then(keep);
    void listen<string>(TMUX_CLOSED_EVENT, (key) => {
      describedRef.current.delete(key);
    }).then(keep);
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, []);

  /** Sessions detached from by hand, which a refresh must not bring back. */
  const skippedRef = useRef(new Set<string>());
  const mirroringRef = useRef(new Set<string>());

  /**
   * Open — or bring up to date — another jterm's window as tabs here.
   *
   * Reads the peer's layout over ssh (`lib/peer.ts`), attaches every session it
   * draws from, waits for tmux to describe them, and only then puts the tabs
   * up. A session that does not arrive in time is left out of this read and
   * picked up by the next. Resolves to a reason when there is nothing to show.
   */
  const mirrorPeer = useCallback(async (host: string): Promise<string | null> => {
    if (mirroringRef.current.has(host)) return null;
    mirroringRef.current.add(host);
    try {
      const layout = await sshApi.jtermLayout(host);
      if (!layout.snapshot) return `${host} has no saved jterm window to open.`;
      const first = mirrorTabs(host, layout, skippedRef.current);
      if (first.tabs.length === 0) {
        return `None of ${host}'s tabs hold panes that can be shown here.`;
      }

      const ready = (key: string) =>
        describedRef.current.has(key) || lostRef.current.has(key);
      const pending = first.sessions.filter((key) => !ready(key));
      if (pending.length > 0) {
        await new Promise<void>((resolve) => {
          let stop: (() => void) | null = null;
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            stop?.();
            resolve();
          };
          const timer = window.setTimeout(done, 20_000);
          void listen<TmuxSessionShape>(TMUX_WINDOWS_EVENT, () => {
            if (pending.every(ready)) done();
          }).then((unlisten) => {
            stop = unlisten;
            if (settled) unlisten();
            for (const key of pending) void tmuxControl.attach(key, 80, 24);
          });
        });
      }

      const notReady = first.sessions.filter((key) => !ready(key));
      const mirror =
        notReady.length === 0
          ? first
          : mirrorTabs(host, layout, new Set([...skippedRef.current, ...notReady]));
      dispatch({
        type: "peer/mirror",
        prefix: peerTabPrefix(host),
        tabs: mirror.tabs,
        activeTabId: mirror.activeTabId,
      });
      return null;
    } catch (error) {
      return String(error);
    } finally {
      mirroringRef.current.delete(host);
    }
  }, []);

  /** Open a peer's window from the panel: everything, including tabs that
   *  were detached from before — asking again is asking for all of it. */
  const openPeer = useCallback(
    (host: string) => {
      for (const key of [...skippedRef.current]) {
        if (splitKey(key).host === host) skippedRef.current.delete(key);
      }
      return mirrorPeer(host);
    },
    [mirrorPeer],
  );

  /**
   * Keep mirrored windows following their peers. A tab opened, split or
   * renamed over there shows up here within this long; one closed there goes
   * at once, because its session ends.
   */
  const PEER_REFRESH_MS = 15_000;
  useEffect(() => {
    const timer = window.setInterval(() => {
      const hosts = new Set<string>();
      for (const tab of workspaceRef.current.tabs) {
        if (!isPeerTabId(tab.id)) continue;
        for (const key of controlKeysOfTab(tab)) {
          const { host } = splitKey(key);
          if (host !== null) hosts.add(host);
        }
      }
      for (const host of hosts) void mirrorPeer(host);
    }, PEER_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [mirrorPeer]);

  const mirrorPeerRef = useRef(mirrorPeer);
  mirrorPeerRef.current = mirrorPeer;

  /**
   * Reattach to whatever was attached when the app last closed.
   *
   * Control-mode tabs are not in the snapshot — see `state/snapshot.ts` — so
   * this is what brings them back, and it brings them back from tmux rather
   * than from a recording of tmux. A session that has since gone away simply
   * yields no windows and no tabs.
   *
   * The size is a guess until the first pane has measured itself, at which
   * point the real one follows within a frame. Attaching cannot wait for a pane
   * that does not exist until attaching has happened.
   */
  const reattach = useCallback((sessions: string[]) => {
    for (const name of sessions) {
      void tmuxControl.attach(name, 80, 24);
    }
  }, []);
  // Read through a ref by the restore effect, which runs once on mount and must
  // not be rebuilt — or re-run — when this callback is.
  const reattachRef = useRef(reattach);
  reattachRef.current = reattach;

  /* ── Persistence ──────────────────────────────────────────────────── */

  useEffect(() => {
    configurePersistence(() => {
      const current = workspaceRef.current;
      return encode(current, snapshotContent(livePaneIds(current)));
    });
    const stopContent = onContentChange(markDirty);
    const stopTriggers = installFlushTriggers();
    return () => {
      stopContent();
      stopTriggers();
    };
  }, []);

  // Structural changes are worth saving too, but only once the restored
  // workspace is the one in hand — saving before then would overwrite the file
  // being restored from with an empty default.
  useEffect(() => {
    if (loaded) markDirty();
  }, [workspace, loaded]);

  /* ── The file tree's root ─────────────────────────────────────────── */

  // Whatever directory the focused terminal is in. A notepad or a browser has
  // no opinion, so the tree simply stays where it was rather than jumping to
  // home every time focus crosses a pane that is not a shell.
  const focusedCwd = (() => {
    const tab = activeTab(workspace);
    const pane = tab ? tab.panes[tab.focusedPaneId] : null;
    return pane?.kind === "terminal" ? pane.cwd : undefined;
  })();

  // Tracked separately from `sidebarRoot` so that walking up the tree by hand
  // is not undone on the next render — the root only follows the shell when
  // the shell has actually moved.
  const syncedCwd = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (focusedCwd && focusedCwd !== syncedCwd.current) {
      syncedCwd.current = focusedCwd;
      setSidebarRoot(focusedCwd);
    }
  }, [focusedCwd]);

  useEffect(() => {
    if (!workspace.sidebarOpen || sidebarRoot !== null) return;
    void fs.home().then((home) => setSidebarRoot((current) => current ?? home));
  }, [workspace.sidebarOpen, sidebarRoot]);

  /* ── Opening a file ───────────────────────────────────────────────── */

  /**
   * Put a new pane wherever the user asked opened things to go.
   *
   * The *where* half of opening a file, on its own, for the things that open
   * as a pane without being a file — a diff from the Git tab. The setting is
   * still called "open files in", and what it means is "things I open from
   * the sidebar": a diff popping up where a file would is what someone who
   * chose pop-ups for files expects, and a different rule for each would be a
   * second setting nobody asked for. `target` overrides it for a caller that
   * means something specific.
   *
   * Settings are read at the moment of the click rather than closed over, so
   * this callback survives a preference change without being rebuilt.
   */
  const openPane = useCallback(
    (kind: PaneKind, seed: Partial<PaneState>, target?: FileOpenTarget) => {
      const settings = getSettings();
      const tab = activeTab(workspaceRef.current);
      const where = target ?? settings.openFilesIn;

      // The default, and the reason it is: a file picked out of the tree is
      // usually something to look at *while* carrying on, not something to
      // rearrange the window for.
      if (where === "popup") {
        dispatch({ type: "popup/open", kind, seed });
        return;
      }

      if (where === "pane" && tab) {
        const { axis, before } = splitPlacement(settings.openPaneDirection);
        dispatch({
          type: "pane/split",
          tabId: tab.id,
          paneId: tab.focusedPaneId,
          axis,
          before,
          kind,
          seed,
        });
        return;
      }
      dispatch({ type: "tab/open", kind, seed });
    },
    [],
  );

  /**
   * Open a file in whichever pane suits it, wherever the user asked files to go.
   *
   * Two decisions, kept apart. *What* opens it is the extension's business, in
   * `kindForPath`, so "what opens a `.stl`" is answered in one place for every
   * route a file can arrive by. *Where* it opens is the user's, in settings —
   * see `openPane` — and `target` overrides that for the one caller that means
   * something specific: the tab strip's `Open file…`, which says "tab" on the
   * label.
   */
  const openPath = useCallback(
    (path: string, target?: FileOpenTarget) => {
      // Remembered before it is opened, so the list is right even if opening
      // it fails: what the menu offers is "files you have opened", not "files
      // that still exist", and a path that has gone is better shown and
      // refused than quietly missing.
      rememberFile(path);
      openPane(kindForPath(path), { path } as Partial<PaneState>, target);
    },
    [openPane],
  );

  /**
   * Put back something that was open before.
   *
   * A file is simply opened again, wherever files go. A closed *pane* cannot be
   * resurrected — the process it held is gone — so what comes back is a pane in
   * the same place with the command typed at the prompt, which is the same
   * offer a pane restored after a crash makes and the same promise: the words
   * are put there, running them is yours.
   *
   * The pane's id is minted here rather than in the reducer so the draft can be
   * put where the pane will look for it. `newPane` spreads the seed over its
   * own id, which is what makes that possible.
   */
  const openRecent = useCallback(
    (entry: Recent) => {
      if (entry.kind === "file") {
        openPath(entry.path);
        return;
      }

      if (entry.pane === "browser" && entry.url) {
        dispatch({ type: "tab/open", kind: "browser", seed: { url: entry.url } });
        return;
      }
      if (entry.pane !== "terminal") {
        if (entry.path) openPath(entry.path);
        return;
      }

      const id = newId();
      // A tool that can pick its own session up is asked to; anything else is
      // handed back the line it was running.
      const line = resumeLine(entry.command) ?? entry.command;
      if (line) updateContent(id, { draft: line });
      dispatch({
        type: "tab/open",
        kind: "terminal",
        seed: {
          id,
          cwd: entry.cwd,
          command: entry.command,
          profile: entry.profile,
        } as Partial<PaneState>,
      });
    },
    [openPath],
  );

  const openFile = useCallback(
    async (target?: FileOpenTarget) => {
      const path = await dialog.open();
      if (path) openPath(path, target);
    },
    [openPath],
  );

  /* ── Closing things ───────────────────────────────────────────────── */

  /**
   * Ask before discarding an unsaved buffer.
   *
   * A scratch note counts: its text lives only in the session snapshot, and
   * closing the pane is what removes it from there. Everything else — a shell,
   * a page, a picture — can be reopened, so nothing is asked about those.
   */
  const confirmDiscard = useCallback(async (panes: PaneState[]): Promise<boolean> => {
    const unsaved = panes.filter((pane) => pane.kind === "notepad" && pane.dirty);
    if (unsaved.length === 0) return true;
    const names = unsaved.map((pane) => paneLabel(pane)).join(", ");
    return dialog.confirmDiscard(names);
  }, []);

  /**
   * Ask before closing a tab or pane at all.
   *
   * Closing ends whatever the shell was doing, and the close control sits close
   * enough to everything else in a header that a stray click is easy. Holding
   * Shift is the way past it for someone who meant it. An unsaved note is asked
   * about by `confirmDiscard` instead — that question already covers this one,
   * and two dialogs in a row for one click would be one too many — and it is
   * still asked with Shift held, since it is the one close that loses work.
   */
  const confirmClose = useCallback(
    async (panes: PaneState[], what: string, skip: boolean): Promise<boolean> => {
      if (panes.some((pane) => pane.kind === "notepad" && pane.dirty)) {
        return confirmDiscard(panes);
      }
      if (skip) return true;
      return dialog.confirm(`Close ${what}? Hold Shift to close without asking.`, "Close");
    },
    [confirmDiscard],
  );

  const closeTab = useCallback(
    async (tabId: string, skipConfirm = false) => {
      const tab = workspaceRef.current.tabs.find((candidate) => candidate.id === tabId);
      // Closing a tab mirrored from another jterm stops showing it here. It
      // never ends the shells: those are that machine's tabs, and someone may
      // well be sitting in front of them.
      if (tab && isPeerTabId(tab.id)) {
        for (const key of controlKeysOfTab(tab)) controlSessionsRef.current.detach(key);
        return;
      }
      if (tab) {
        const panes = Object.values(tab.panes);
        if (!(await confirmClose(panes, `“${tabLabel(tab)}”`, skipConfirm))) return;
      }
      // Remembered on the way out: this is the only moment the pane's own
      // record of what it was running still exists.
      if (tab) for (const pane of Object.values(tab.panes)) rememberPane(pane);
      // Disposal happens here rather than in the reducer: killing a shell is not
      // something a pure function should be doing, and a reducer that did it
      // could not be run twice safely.
      if (tab) await Promise.all(Object.values(tab.panes).map((pane) => disposePane(pane)));
      dispatch({ type: "tab/close", tabId });
    },
    [confirmClose],
  );

  /**
   * Close one pane, wherever it is.
   *
   * Told only the pane, because a pane can now be in a tab or floating on the
   * rail and the caller — a header button, a keystroke — has no reason to know
   * which. `locatePane` answers that once, here, rather than at every call.
   */
  const closePane = useCallback(
    async (paneId: string, skipConfirm = false) => {
      const found = locatePane(workspaceRef.current, paneId);
      if (found === null) return;
      // The same rule for one pane of a mirrored tab.
      if (found.tabId !== null && isPeerTabId(found.tabId)) {
        const key = controlKeyOf(found.pane);
        if (key !== null) {
          controlSessionsRef.current.detach(key);
          return;
        }
      }
      if (!(await confirmClose([found.pane], `“${paneLabel(found.pane)}”`, skipConfirm))) return;
      rememberPane(found.pane);
      await disposePane(found.pane);
      dispatch(
        found.tabId === null
          ? { type: "popup/close", paneId }
          : { type: "pane/close", tabId: found.tabId, paneId },
      );
    },
    [confirmClose],
  );

  /* ── Changing what a pane is ──────────────────────────────────────── */

  /**
   * Swap a pane for a different kind of pane, in place.
   *
   * A replacement is a close and an open at once, so it owes the same duties as
   * closing: ask before an unsaved buffer goes, and hand back the shell, the
   * scrollback file and the draft that the pane owned. The reducer mints a new
   * id for the pane that arrives, which is what makes disposing of the old one
   * safe to do first.
   */
  const replacePane = useCallback(
    async (paneId: string, kind: PaneKind, seed?: Partial<PaneState>) => {
      const pane = locatePane(workspaceRef.current, paneId)?.pane;
      if (!pane) return;
      // Picking the kind a pane already is means "leave it alone", not "start
      // it again". The menu lists every kind including the current one, and a
      // shell that is halfway through something is far too expensive to lose to
      // a slip of the mouse. A file always goes through, since choosing one is
      // a request for that file.
      if (pane.kind === kind && seed === undefined) return;
      if (!(await confirmDiscard([pane]))) return;
      await disposePane(pane);
      dispatch({ type: "pane/replace", paneId, kind, seed });
    },
    [confirmDiscard],
  );

  /**
   * Hand a pane to another window, or to one opened for it.
   *
   * The order matters and is the whole of the risk: the pane is removed here
   * only once the other window has confirmed the handover. A pane taken out
   * first and delivered nowhere would be a shell still running with nothing on
   * screen attached to it and no way to get back to it. Nothing is disposed —
   * `pane/eject` exists precisely so that leaving cannot be mistaken for
   * being killed.
   */
  const moveToWindow = useCallback(async (paneId: string, label: string | null) => {
    const found = locatePane(workspaceRef.current, paneId);
    if (found === null) return;

    // A window opened for this pane is not listening the moment it exists, so
    // the handover waits for it to say it has mounted. If it never does, the
    // pane stays exactly where it is.
    const opened = label === null ? await openWorkspaceWindow() : null;
    const target = label ?? opened?.label ?? null;
    if (target === null) return;
    if (opened !== null) {
      const up = await opened.ready.then(
        () => true,
        () => false,
      );
      if (!up) return;
    }

    const sent = await sendPaneToWindow(target, {
      pane: found.pane,
      content: getContent(paneId),
      // It arrives as whatever it already was: floating stays floating.
      as: found.tabId === null ? "popup" : "tab",
    });
    if (!sent) return;

    dispatch({ type: "pane/eject", paneId });
    // The content has been handed over; keeping a copy here would put the note
    // back into this window's snapshot as a pane that is no longer in it.
    dropContent(paneId);
  }, []);

  const paneMenu = useMemo<PaneMenuActions>(
    () => ({
      onReplace: (paneId, kind) => void replacePane(paneId, kind),
      onReplaceWithFile: (paneId) =>
        void dialog.open().then((path) => {
          if (path) {
            void replacePane(paneId, kindForPath(path), { path } as Partial<PaneState>);
          }
        }),
      // A move is not a close: the pane keeps its id and the shell behind it
      // never notices, so there is nothing to confirm and nothing to dispose.
      onMovePane: (paneId, to) => dispatch({ type: "pane/moveTo", paneId, to }),
      onMoveToWindow: (paneId, label) => void moveToWindow(paneId, label),
      // Nothing is destroyed by this one, so it needs no confirmation and no
      // disposal — see `tab/absorb`.
      onAbsorbTab: (tabId, paneId, sourceTabId) =>
        dispatch({
          type: "tab/absorb",
          sourceTabId,
          targetTabId: tabId,
          targetPaneId: paneId,
        }),
      // Two of the three levels a theme can be chosen at. The third is the
      // app's, which is a preference and lives in the Settings window.
      onTabTheme: (tabId, theme) => dispatch({ type: "tab/theme", tabId, theme }),
      onPaneTheme: (paneId, theme) => dispatch({ type: "pane/theme", paneId, theme }),
      // The same two levels again, for the icon rather than the colours.
      onTabProfile: (tabId, profile) => dispatch({ type: "tab/profile", tabId, profile }),
      onPaneProfile: (paneId, profile) => dispatch({ type: "pane/profile", paneId, profile }),
      // And once more for the name.
      onTabRename: (tabId, title) => dispatch({ type: "tab/rename", tabId, title }),
      onPaneRename: (paneId, name) => dispatch({ type: "pane/rename", paneId, name }),
    }),
    [replacePane, moveToWindow],
  );

  /* ── Dragging a tab into the workspace ────────────────────────────── */

  /**
   * A tab dragged below the strip becomes a split.
   *
   * The work is split three ways because no one part knows enough on its own:
   * the strip owns the pointer, the workspace owns the pane rectangles and so
   * is the only thing that can say *where* a drop would land, and only this
   * component can dispatch. So the strip reports where the pointer is, the
   * workspace reports back what that means, and the release turns the latest
   * answer into an action.
   */
  const [tabDrag, setTabDrag] = useState<TabDrag | null>(null);
  const tabDropRef = useRef<TabDropTarget | null>(null);

  const noteTabDropTarget = useCallback((target: TabDropTarget | null) => {
    tabDropRef.current = target;
  }, []);

  const dropTabInWorkspace = useCallback((sourceTabId: string): boolean => {
    const target = tabDropRef.current;
    // Released over nothing in particular — the sidebar, the gap, its own
    // workspace. The tab stays a tab.
    if (target === null) return false;
    dispatch({
      type: "tab/graft",
      sourceTabId,
      targetTabId: target.tabId,
      targetPaneId: target.paneId,
      edge: target.edge,
    });
    return true;
  }, []);

  /* ── Tools for the agent ──────────────────────────────────────────── */

  /**
   * Answer the sidebar agent's MCP tool calls.
   *
   * The backend speaks the protocol and hands each tool call to the window the
   * agent belongs to; this is that window running it against its own workspace.
   * The tools themselves are in `lib/mcp.ts`. The label is checked as well as
   * the event being aimed here, because a listener hears events for every
   * target, and two windows answering one call would do everything twice.
   */
  const toolContext = useMemo<ToolContext>(
    () => ({
      getWorkspace: () => workspaceRef.current,
      dispatch,
      openPath: (path, target) => openPath(path, target),
      terminal: terminalHandle,
      newId,
      setDraft: (paneId, text) => updateContent(paneId, { draft: text }),
      readText: (paneId) => getContent(paneId).text ?? "",
      writeText: (paneId, text) => updateContent(paneId, { text }),
      splitDirection: () => getSettings().openPaneDirection,
      sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
    }),
    [openPath],
  );

  useEffect(() => {
    const context = toolContext;
    const here = currentWindowLabel();
    let stop: (() => void) | null = null;
    let disposed = false;
    void listen<McpRequest>(MCP_REQUEST_EVENT, (request) => {
      if (request.window !== here) return;
      void handleRequest(request.method, request.params, context).then(
        (result) => mcp.respond(request.id, result),
        (error: unknown) =>
          mcp.respond(request.id, null, error instanceof Error ? error.message : String(error)),
      );
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [toolContext]);

  /* ── Closing the window ───────────────────────────────────────────── */

  /**
   * Ask before the window takes unsaved buffers with it.
   *
   * Terminals and viewers are not asked about: a shell can be started again and
   * a file reopened. A notepad that has never been saved exists only in the
   * session snapshot, and closing the window is the one moment where the user
   * plainly means to stop — so it is the one moment worth interrupting.
   *
   * The snapshot is flushed either way. Answering "close anyway" should still
   * leave everything recoverable on the next launch; the prompt is about the
   * *file* the buffer was never written to, not about losing the text.
   */
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      const stop = await win.onCloseRequested(
        createCloseRequestHandler(
          win,
          () => workspaceRef.current,
          async () => {
            // The window's agent goes with the window: its MCP tools answer
            // for this window alone, and would have nothing left to act on.
            await pty.kill(agentPaneId(currentWindowLabel()));
            if (!isMainWindow()) await session.drop();
          },
        ),
      );
      if (disposed) stop();
      else unlisten = stop;
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /* ── Keyboard ─────────────────────────────────────────────────────── */

  // Read through a ref so the key handler does not have to be rebuilt — and
  // re-registered — every time the workspace changes.
  const closePaneRef = useRef(closePane);
  closePaneRef.current = closePane;

  /** Do the jterm thing: split jterm's panes, move between jterm's panes. */
  const runLocal = useCallback(
    (id: ActionId, index?: number) => {
      const current = workspaceRef.current;
      const tab = activeTab(current);
      const tabId = tab?.id ?? null;
      const paneId = tab?.focusedPaneId ?? null;
      const kind: PaneKind = tab && paneId ? (tab.panes[paneId]?.kind ?? "terminal") : "terminal";

      switch (id) {
        case "tab.new":
          dispatch({ type: "tab/new", kind: "terminal" });
          return;
        case "tab.next":
          dispatch({ type: "tab/step", delta: 1 });
          return;
        case "tab.prev":
          dispatch({ type: "tab/step", delta: -1 });
          return;
        case "tab.byIndex":
          if (index !== undefined) dispatch({ type: "tab/selectIndex", index });
          return;

        case "pane.splitRight":
        case "pane.splitDown":
          // A split makes another of whatever you are looking at, which is
          // nearly always what is wanted and is one keystroke either way.
          if (tabId && paneId) {
            dispatch({
              type: "pane/split",
              tabId,
              paneId,
              axis: id === "pane.splitRight" ? "x" : "y",
              kind,
            });
          }
          return;

        case "pane.close":
          // Whatever has the keyboard: the pane floating over the tab if one
          // does, else the focused pane of the tab underneath. Always asks:
          // Shift is part of the default binding off macOS, so it cannot also
          // mean "don't ask" here, and the dialog's Enter is one key anyway.
          if (current.focusedPopupId !== null) {
            void closePaneRef.current(current.focusedPopupId);
          } else if (paneId) {
            void closePaneRef.current(paneId);
          }
          return;

        case "pane.zoom":
          if (tabId) dispatch({ type: "pane/zoom", tabId });
          return;

        case "pane.focusLeft":
        case "pane.focusRight":
        case "pane.focusUp":
        case "pane.focusDown":
          if (tabId) {
            dispatch({
              type: "pane/focusDirection",
              tabId,
              direction: id.replace("pane.focus", "").toLowerCase() as Direction,
            });
          }
          return;

        case "pane.growLeft":
        case "pane.growRight":
        case "pane.growUp":
        case "pane.growDown":
          if (tabId) {
            dispatch({
              type: "pane/nudge",
              tabId,
              direction: id.replace("pane.grow", "").toLowerCase() as Direction,
            });
          }
          return;

        // The pane with the keyboard, not the whole window: see `fontSize` on a
        // pane. A pane that has never been zoomed steps from the setting, and
        // reset hands it back to the setting rather than pinning today's value.
        case "view.zoomIn":
        case "view.zoomOut":
        case "view.zoomReset": {
          const targetId = current.focusedPopupId ?? paneId;
          if (!targetId) return;
          if (id === "view.zoomReset") {
            dispatch({ type: "pane/fontSize", paneId: targetId, fontSize: undefined });
            return;
          }
          const target =
            current.focusedPopupId !== null
              ? current.popups.find((popup) => popup.pane.id === targetId)?.pane
              : tab?.panes[targetId];
          const from = target?.fontSize ?? getSettings().fontSize;
          dispatch({
            type: "pane/fontSize",
            paneId: targetId,
            fontSize: stepFontSize(from, id === "view.zoomIn" ? "in" : "out"),
          });
          return;
        }

        case "history.search":
          setSearchingHistory(true);
          return;

        case "window.fullscreen":
          void toggleFullscreen();
          return;

        case "window.settings":
          void openSettingsWindow();
          return;

        case "terminal.eof": {
          // The way back to end-of-file, which splitting on Mod+D took away.
          const targetId = focusedTerminalId(current);
          if (targetId) terminalHandle(targetId)?.send("\x04");
          return;
        }

        case "edit.copy": {
          const targetId = focusedTerminalId(current);
          if (targetId) {
            const selection = terminalHandle(targetId)?.getSelection() ?? "";
            if (selection) void writeClipboard(selection);
          }
          return;
        }

        case "edit.paste": {
          const targetId = focusedTerminalId(current);
          if (targetId) {
            const handle = terminalHandle(targetId);
            if (handle) {
              void (async () => {
                const text = await readClipboard();
                if (text) {
                  handle.paste(text);
                  return;
                }
                const imagePath = await saveClipboardImage();
                if (imagePath) {
                  handle.paste(formatDroppedPaths([imagePath], isWindows()));
                }
              })();
            }
          }
          return;
        }
      }
    },
    [],
  );

  /**
   * The same shortcuts, offered to tmux first when the focused pane is in it.
   *
   * This is what "seamless" comes down to. Inside a tmux-backed pane `Mod+D`
   * makes a tmux split, not a jterm one — so the split lands in the session
   * that survives the app, and the muscle memory does not have to know which
   * kind of pane it is aimed at. Tabs are never forwarded: a jterm tab is a
   * window of the app and has no tmux counterpart.
   *
   * tmux declining is not a dead end. `runTmuxAction` resolves false when a
   * focus move has run out of tmux panes to reach, and the jterm move then
   * happens instead — which is how the focus crosses from the last tmux pane to
   * the jterm pane beside it without the user noticing there was a boundary.
   */
  const runAction = useCallback(
    (id: ActionId, index?: number) => {
      const tab = activeTab(workspaceRef.current);
      const pane = tab ? tab.panes[tab.focusedPaneId] : undefined;
      const session = pane?.kind === "terminal" ? pane.tmux : undefined;
      const controlPane = pane?.kind === "terminal" ? pane.tmuxPane : undefined;

      if (session && isTmuxAction(id) && getSettings().tmuxKeys) {
        // In control mode the pane is addressable directly, which is exact;
        // otherwise the best that can be aimed at is the session's own idea of
        // where it is.
        const offer = controlPane
          ? runControlAction(pane!.id, id)
          : runTmuxAction(session, id);
        void offer.then((taken) => {
          if (!taken) runLocal(id, index);
        });
        return;
      }
      runLocal(id, index);
    },
    [runLocal],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const hit = resolve(event);
      if (hit === null) return;

      // Copy and paste are only ours when a terminal has the keyboard. In a
      // notepad or an address bar the platform's own handling is correct, and
      // taking it over would break selection-aware paste.
      if (hit.id === "edit.copy" || hit.id === "edit.paste") {
        if (focusedTerminalId(workspaceRef.current) === null) return;
      }

      // Capture phase, so this runs before xterm sees the key and forwards it
      // to the shell.
      event.preventDefault();
      event.stopPropagation();
      runAction(hit.id, hit.index);
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [runAction]);

  // The webview's own context menu is a browser artefact in an app window.
  // Text fields keep theirs, since that one is genuinely useful.
  useEffect(() => {
    if (!isTauri()) return;
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea")) return;
      event.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, []);

  /* ── Native file drag-and-drop into terminals ─────────────────────── */

  // Where a dragged OS file would land, in viewport pixels, so the terminal
  // underneath can show the same drop highlight panes use when rearranging.
  const [fileDropRect, setFileDropRect] = useState<DropBox | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    // Remember whether the current native drag actually carries file paths.
    // Non-file drags (such as selected text) still fire enter/over/leave with
    // an empty path list and should not flash a drop target on terminals.
    let hasFiles = false;

    const updateHover = (position: { x: number; y: number }) => {
      const hit = terminalDropTargetAt(position);
      const next = hit ? boxOf(hit.element) : null;
      setFileDropRect((current) => (sameBox(current, next) ? current : next));
    };

    void (async () => {
      const [{ getCurrentWebview }, { getCurrentWindow }] = await Promise.all([
        import("@tauri-apps/api/webview"),
        import("@tauri-apps/api/window"),
      ]);
      const stop = await getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter") {
          hasFiles = payload.paths.length > 0;
          if (!hasFiles) {
            setFileDropRect(null);
            return;
          }
          updateHover(payload.position);
          return;
        }
        if (payload.type === "over") {
          if (hasFiles) updateHover(payload.position);
          return;
        }
        if (payload.type === "leave") {
          hasFiles = false;
          setFileDropRect(null);
          return;
        }
        hasFiles = false;
        setFileDropRect(null);
        const text = formatDroppedPaths(payload.paths, isWindows());
        if (!text) return;
        const hit = terminalDropTargetAt(payload.position);
        if (hit === null) return;
        const handle = terminalHandle(hit.id);
        if (handle === null) return;

        // Move jterm's focus onto the terminal that caught the drop, then bring
        // the window forward so the user can press Enter or type immediately
        // after dragging a file in from Finder.
        const current = workspaceRef.current;
        if (current.popups.some((popup) => popup.pane.id === hit.id)) {
          dispatch({ type: "popup/focus", paneId: hit.id });
        } else {
          const found = locatePane(current, hit.id);
          if (found?.tabId) {
            dispatch({ type: "pane/focus", tabId: found.tabId, paneId: hit.id });
          }
        }
        handle.focus();
        handle.paste(text);
        void getCurrentWindow().setFocus();
      });
      if (disposed) stop();
      else unlisten = stop;
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /** The same two ways back in as the session picker's, for the titlebar's
   *  orphan menu. See `OrphanedSessions`. */
  const orphanActions = useMemo(
    () => ({
      attach: (session: string) =>
        dispatch({ type: "tab/open", kind: "terminal", seed: { tmux: session } }),
      // As in the picker: no tab is made here, because tmux is about to say
      // which windows it has and the tabs come from that.
      attachControl: (session: string) => void tmuxControl.attach(session, 80, 24),
    }),
    [],
  );

  const tabs = useMemo(() => workspace.tabs, [workspace.tabs]);

  return (
    <ControlSessionsProvider value={controlSessions}>
      <div className="flex h-full w-full flex-col overflow-hidden bg-surface-0">
        {settingUp ? (
          <SetupDialog
            onClose={() => {
              const tab = activeTab(workspaceRef.current);
              if (tab) terminalHandle(tab.focusedPaneId)?.focus();
            }}
            onInstall={openTyped}
            onTmuxFound={() => setHasTmux(true)}
          />
        ) : null}
        {searchingHistory ? (
          <HistorySearch
            home={home}
            onClose={() => setSearchingHistory(false)}
            onPick={(command) => {
              // Typed at the prompt, never submitted — the same promise the
              // restored draft line makes. See `HistorySearch`.
              const tab = activeTab(workspaceRef.current);
              if (tab === null) return;
              const handle = terminalHandle(tab.focusedPaneId);
              handle?.paste(command);
              handle?.focus();
            }}
          />
        ) : null}

        {pickingSession ? (
          <TmuxSessions
            onClose={() => setPickingSession(false)}
            onAttach={(session) => {
              setPickingSession(false);
              dispatch({ type: "tab/open", kind: "terminal", seed: { tmux: session } });
            }}
            onAttachControl={(session) => {
              setPickingSession(false);
              // No tab is made here. tmux is about to say which windows it has,
              // and the tabs come from that — making one now would leave a stray
              // pane beside the ones tmux is about to describe.
              void tmuxControl.attach(session, 80, 24);
            }}
            onDetach={(session) => {
              void tmuxControl.detach(session);
            }}
          />
        ) : null}

        {pickingRemote ? (
          <RemoteHosts
            onClose={() => setPickingRemote(false)}
            // As with a local control session, no tab is made here: tmux is
            // about to say which windows the session has.
            onAttach={(key) => void tmuxControl.attach(key, 80, 24)}
            onDetach={(key) => void tmuxControl.detach(key)}
            onOpenPeer={openPeer}
            onShell={(target) => {
              setPickingRemote(false);
              // An ordinary terminal running ssh — where a password prompt can be
              // answered, and a host without tmux is still a shell. The same path
              // the agent's `open_terminal` takes, which already knows how long
              // a new shell needs before it is typed into.
              void callTool(
                "open_terminal",
                { command: `ssh ${target}`, run: true, where: "tab" },
                toolContext,
              );
            }}
          />
        ) : null}

        <TabStrip
          tabs={tabs}
          activeTabId={workspace.activeTabId}
          onSelect={(tabId) => dispatch({ type: "tab/select", tabId })}
          onClose={(tabId, skipConfirm) => void closeTab(tabId, skipConfirm)}
          onNew={(kind) => dispatch({ type: "tab/new", kind })}
          // The label says "Open file…" under a new-tab button, so it makes a tab
          // whatever the preference says.
          onOpenFile={() => void openFile("tab")}
          onOpenRecent={openRecent}
          onTmuxSessions={hasTmux ? () => setPickingSession(true) : null}
          onRemoteHosts={() => setPickingRemote(true)}
          orphanActions={hasTmux ? orphanActions : null}
          paneMenu={paneMenu}
          sidebarOpen={workspace.sidebarOpen}
          onToggleSidebar={() => dispatch({ type: "ui/sidebar" })}
          onOpenSettings={() => void openSettingsWindow()}
          onReorder={(tabId, toIndex) => dispatch({ type: "tab/reorder", tabId, toIndex })}
          onDragOverWorkspace={setTabDrag}
          onDropInWorkspace={dropTabInWorkspace}
        />

        <div className="flex min-h-0 flex-1">
          {/* Hidden while closed, not unmounted. Opening the sidebar narrows every
              pane, and every terminal then refits and rewraps its scrollback — work
              that holds the page up until it is done. A tree mounted at that moment
              has nothing in hand, so it said "reading…" for as long as the
              terminals took. One that never went away opens showing what it had,
              and catches up behind that. */}
          <div
            className={cn("shrink-0 border-r border-border", !workspace.sidebarOpen && "hidden")}
            style={{ width: settings.sidebarWidth }}
          >
            <Sidebar
              root={sidebarRoot}
              visible={workspace.sidebarOpen}
              tab={workspace.sidebarTab ?? "files"}
              onTab={(tab) => dispatch({ type: "ui/sidebarTab", tab })}
              onOpen={openPath}
              onOpenPane={openPane}
              theme={windowTheme}
            />
          </div>

          <div className="relative min-h-0 flex-1">
            {/* Under the panes, and drawn whether or not they have loaded yet:
                this is the one thing on screen that has nothing to wait for. */}
            <AmbientBackdrop theme={resolveTheme(windowTheme)} />
            {loaded ? (
              <PaneWorkspace
                key={workspaceGeneration}
                tabs={tabs}
                activeTabId={workspace.activeTabId}
                popups={workspace.popups}
                focusedPopupId={workspace.focusedPopupId}
                dispatch={dispatch}
                onClosePane={(paneId, skipConfirm) => void closePane(paneId, skipConfirm)}
                paneMenu={paneMenu}
                onOpenPane={openPane}
                tabDrag={tabDrag}
                onTabDropTarget={noteTabDropTarget}
              />
            ) : null}
          </div>
        </div>

        {fileDropRect ? (
          <div
            className="pointer-events-none fixed z-[60] border-2 border-brand bg-brand/10"
            style={{
              left: fileDropRect.left,
              top: fileDropRect.top,
              width: fileDropRect.width,
              height: fileDropRect.height,
            }}
          />
        ) : null}

        <ResizeHandles />
        <WindowFrame />
      </div>
    </ControlSessionsProvider>
  );
}

interface DropBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function boxOf(element: HTMLElement): DropBox {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

function sameBox(a: DropBox | null, b: DropBox | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/**
 * Find the visible terminal container under a Tauri drag-drop coordinate.
 *
 * `elementFromPoint` respects z-order, zoom layers, pop-ups, hidden inactive
 * tabs (`visibility: hidden; pointer-events: none`), and modals automatically —
 * the same rules a real click would obey.
 */
function terminalDropTargetAt(position: {
  x: number;
  y: number;
}): { id: string; element: HTMLElement } | null {
  const point = dropClientPosition(position, {
    windows: isWindows(),
    devicePixelRatio: window.devicePixelRatio || 1,
  });
  const hit = document.elementFromPoint(point.x, point.y);
  const host = hit instanceof Element ? hit.closest<HTMLElement>("[data-terminal-id]") : null;
  const id = host?.dataset.terminalId;
  return host && id ? { id, element: host } : null;
}

/**
 * Which live terminal currently owns keyboard copy/paste/EOF, or `null` when
 * focus is in an editor, input field, or non-terminal pane.
 */
function focusedTerminalId(workspace: Workspace): string | null {
  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    const host = active.closest<HTMLElement>("[data-terminal-id]");
    if (host?.dataset.terminalId) return host.dataset.terminalId;
    if (active.closest("input, textarea, [contenteditable='true'], .cm-editor")) return null;
  }
  if (workspace.focusedPopupId !== null) {
    const popup = workspace.popups.find((entry) => entry.pane.id === workspace.focusedPopupId);
    return popup?.pane.kind === "terminal" ? popup.pane.id : null;
  }
  const tab = activeTab(workspace);
  const pane = tab ? tab.panes[tab.focusedPaneId] : null;
  return pane?.kind === "terminal" ? pane.id : null;
}

async function toggleFullscreen(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  await win.setFullscreen(!(await win.isFullscreen()));
}
