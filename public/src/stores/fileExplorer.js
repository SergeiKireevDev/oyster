import { writable } from "svelte/store";

export const fileExplorer = writable({
  mode: "list",
  path: "",
  home: "",
  workdir: "",
  parent: null,
  dirs: [],
  files: [],
  loading: false,
  token: "",
  editPath: "",
  editContent: "",
  // In "preview" mode: the file shown instead of an editor, and what draws it.
  previewPath: "",
  previewKind: "",
  saving: false,
  uploading: false,
  uploadText: "⬆ Upload…",
  error: "",
  saveError: "",
  uploadError: "",
});

export function updateFileExplorer(patch) {
  fileExplorer.update((state) => ({ ...state, ...patch }));
}
