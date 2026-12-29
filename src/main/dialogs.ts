/**
 * Native file pickers.
 *
 * Import needs real on-disk paths (it copies the audio and parses the chart),
 * which an <input type="file"> doesn't give, so the pickers live here. Dropped
 * files take another route: `songs.pathForFile` in the preload.
 */

import { BrowserWindow, dialog } from "electron";

import { AUDIO_EXTENSIONS, MIDI_EXTENSIONS } from "./services/intake.js";

async function open(options: Electron.OpenDialogOptions): Promise<string[]> {
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  // Sheet-style (attached to the window) when there is a window to attach to.
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

export async function pickAudioFile(): Promise<string | null> {
  const [file] = await open({
    properties: ["openFile"],
    filters: [{ name: "Audio", extensions: AUDIO_EXTENSIONS }],
  });
  return file ?? null;
}

/**
 * Everything that makes a song, in one go: several files, or a folder.
 *
 * macOS is the only platform whose dialog can choose files AND folders at once,
 * and it is the only one this app ships for. Elsewhere, folders can be dropped.
 */
export function pickSongFiles(): Promise<string[]> {
  const mac = process.platform === "darwin";
  return open({
    message: "Choose the audio and its MIDI together, or a rhythm-game song folder",
    properties: ["openFile", "multiSelections", ...(mac ? (["openDirectory"] as const) : [])],
    filters: [
      { name: "Songs", extensions: [...AUDIO_EXTENSIONS, ...MIDI_EXTENSIONS, "chart", "sng"] },
    ],
  });
}
