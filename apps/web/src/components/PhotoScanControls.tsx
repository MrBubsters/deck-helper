import { Icon } from "../brand";
import type { PhotoScans } from "../photoScans";

/** Take a photo / upload images, and start over once there are photos. `onReset` clears the caller's own state too. */
export default function PhotoScanControls({ scans, onReset, isBusy = false }: { scans: PhotoScans; onReset: () => void; isBusy?: boolean }) {
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    scans.addFiles(e.target.files);
    e.target.value = ""; // the same file can be picked again
  };
  return (
    <>
      <div className="row gap wrap">
        <button className="btn primary" onClick={() => scans.cameraInput.current?.click()}><Icon name="scan" size={15} /> Take photo</button>
        <button className="btn" onClick={() => scans.fileInput.current?.click()}><Icon name="publish" size={15} /> Upload images</button>
        {scans.photos.length > 0 && <button className="btn ghost" onClick={onReset} disabled={scans.reading || isBusy}>Start over</button>}
      </div>
      <input ref={scans.cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={pick} />
      <input ref={scans.fileInput} type="file" accept="image/*" multiple hidden onChange={pick} />
    </>
  );
}
