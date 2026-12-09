import { photoCardCount, type PhotoScans } from "../photoScans";

/**
 * The photos sent to the card scanner: a note when the server can't read photos, a thumbnail per photo with its
 * status, and a banner for each photo that failed. `onRemove` adds a remove button to each thumbnail.
 */
export default function PhotoStrip({ scans, isAgentAvailable, onRemove }: { scans: PhotoScans; isAgentAvailable: boolean; onRemove?: (id: number) => void }) {
  const { photos } = scans;
  return (
    <>
      {!isAgentAvailable && (
        <div className="banner warn">
          Reading photos needs Claude API credentials, and the server has none. Set ANTHROPIC_API_KEY in the server's environment or its .env file, then restart it.
        </div>
      )}
      {photos.length > 0 && (
        <div className="scan-photos">
          {photos.map((p) => {
            const count = photoCardCount(p);
            return (
              <div key={p.id} className={`scan-photo ${p.status}`} title={p.error}>
                <img src={p.url} alt="" />
                <span className="scan-photo-status">
                  {p.status === "reading" ? "Reading…" : p.status === "error" ? "Failed" : `${count} card${count === 1 ? "" : "s"}`}
                </span>
                {onRemove && <button title="Remove this photo and its cards" aria-label="Remove photo" onClick={() => onRemove(p.id)}>×</button>}
              </div>
            );
          })}
        </div>
      )}
      {photos.filter((p) => p.status === "error").map((p) => (
        <div key={p.id} className="banner warn">A photo could not be read: {p.error}</div>
      ))}
    </>
  );
}
