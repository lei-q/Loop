/**
 * Scanning the pairing QR code (the computer shows it in 设置 → 手机 App).
 *
 * The camera is opened by the page itself (`getUserMedia`) and every frame is decoded in JS (jsQR), so it needs
 * no Google services: most phones in China do not have them, and the official scanner plugin depends on them.
 */
import jsQR from "jsqr";

/** The pairing link inside what a QR code said, or null when it is something else. */
export function pairingLinkIn(text: string): string | null {
  const m = text.trim().match(/loop:\/\/pair\/[A-Za-z0-9_-]+/);
  return m ? m[0] : null;
}

/** Text of the QR code in this picture, or null. */
export function decodeFrame(image: ImageData): string | null {
  // The code on a screen is dark on light, never the other way round: skipping the inverted try halves the work.
  return jsQR(image.data, image.width, image.height, { inversionAttempts: "dontInvert" })?.data ?? null;
}

export type CameraProblem = "denied" | "no-camera" | "unavailable";

/** What went wrong opening the camera, in the terms the screen uses. */
export function cameraProblem(e: unknown): CameraProblem {
  const name = (e as { name?: string })?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no-camera";
  return "unavailable";
}

/** Open the back camera (any camera when there is no back one). */
export async function openCamera(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("no mediaDevices"), { name: "NotSupportedError" });
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    if ((e as { name?: string })?.name === "OverconstrainedError") return navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    throw e;
  }
}
