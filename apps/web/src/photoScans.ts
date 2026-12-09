import { useEffect, useRef, useState } from "react";
import { api, type ScanResult } from "./api";
import { photoDataUrl } from "./util";

/** One photo being read (or read) by the server's card scanner. */
export interface Photo {
  id: number;
  /** Object URL for the thumbnail. */
  url: string;
  status: "reading" | "done" | "error";
  error?: string;
  result?: ScanResult;
}

/** Cards a photo was read as, counting copies. */
export const photoCardCount = (p: Photo) => (p.result?.cards ?? []).reduce((n, c) => n + c.qty, 0);

/**
 * Photos sent to the card scanner: add files (each is read on the server as soon as it is added), follow their status,
 * remove one or start over. `onResult` runs once for each photo that was read. Thumbnail URLs are released on unmount.
 * Render the file inputs with `PhotoScanControls` and the thumbnails with `PhotoStrip`.
 */
export function usePhotoScans(onResult?: (result: ScanResult) => void) {
  const [photos, setPhotos] = useState<Photo[]>([]);
  const nextId = useRef(1);
  const cameraInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  const latestOnResult = useRef(onResult);
  latestOnResult.current = onResult;
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const addFiles = (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      const id = nextId.current++;
      const url = URL.createObjectURL(file);
      urls.current.push(url);
      setPhotos((ps) => [...ps, { id, url, status: "reading" }]);
      const settle = (patch: Partial<Photo>) => setPhotos((ps) => ps.map((p) => (p.id === id ? { ...p, ...patch } : p)));
      photoDataUrl(file)
        .catch(() => { throw new Error("This image could not be opened. Use a JPEG or PNG photo."); })
        .then((image) => api.scan(image))
        .then((result) => {
          latestOnResult.current?.(result);
          settle({ status: "done", result });
        })
        .catch((e: Error) => settle({ status: "error", error: e.message }));
    }
  };

  return {
    photos,
    reading: photos.some((p) => p.status === "reading"),
    addFiles,
    removePhoto: (id: number) => setPhotos((ps) => ps.filter((p) => p.id !== id)),
    reset: () => setPhotos([]),
    cameraInput,
    fileInput,
  };
}

export type PhotoScans = ReturnType<typeof usePhotoScans>;
