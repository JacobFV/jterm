/**
 * Turning files dragged onto the window into text a shell or CLI agent accepts.
 *
 * Terminals do not send file bytes over a pty when you drag a picture or file
 * onto them: they paste the path, quoted so a space or punctuation character in
 * the filename does not split it into two arguments, and let the shell or TUI
 * (Claude Code, Codex, Gemini CLI, agy) read the file itself.
 *
 * Kept pure so every quoting rule and coordinate conversion can be tested in
 * node without a webview.
 */

/**
 * Characters safe to leave unquoted in a POSIX shell word.
 *
 * Deliberately ASCII-only: macOS screenshot filenames contain U+202F (narrow
 * no-break space) before AM/PM, which looks like a space and is safer inside
 * quotes than left bare.
 */
const SAFE_POSIX = /^[A-Za-z0-9._/@:+,-]+$/;

/** Characters safe to leave unquoted in a Windows path argument. */
const SAFE_WINDOWS = /^[A-Za-z0-9._\\/:+,-]+$/;

/** Quote one path so a shell or TUI treats it as a single path token. */
export function quoteDroppedPath(path: string, windows: boolean): string {
  if (!path) return "";
  if (windows) {
    if (SAFE_WINDOWS.test(path)) return path;
    return `"${path.replace(/"/g, '\\"')}"`;
  }
  if (SAFE_POSIX.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Format one or more dropped filesystem paths for pasting into a terminal.
 *
 * Empty entries are dropped, and no trailing space is appended — some TUI
 * agents check whether the whole pasted payload is an existing file path before
 * attaching it as an image.
 */
export function formatDroppedPaths(paths: readonly string[], windows: boolean): string {
  const quoted: string[] = [];
  for (const path of paths) {
    if (!path) continue;
    quoted.push(quoteDroppedPath(path, windows));
  }
  return quoted.join(" ");
}

/**
 * Convert a Tauri `DragDropEvent` position into CSS client coordinates for
 * `document.elementFromPoint`.
 *
 * Tauri types the payload as `PhysicalPosition` on every platform, but wry
 * forwards each backend's native coordinate space unchanged:
 *   - macOS (`WKWebView`): AppKit logical points (already CSS pixels).
 *   - Linux (`WebKitGTK`): GTK widget coordinates (already CSS pixels).
 *   - Windows (`WebView2`): Win32 `ScreenToClient` physical pixels, which need
 *     dividing by `devicePixelRatio`.
 *
 * Dividing on macOS would halve every coordinate on a Retina display and drop
 * files onto the wrong split pane.
 */
export function dropClientPosition(
  position: { x: number; y: number },
  options: { windows: boolean; devicePixelRatio: number },
): { x: number; y: number } {
  const scale = options.windows && options.devicePixelRatio > 0 ? options.devicePixelRatio : 1;
  return { x: position.x / scale, y: position.y / scale };
}
