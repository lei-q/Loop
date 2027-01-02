// Development fixtures exercise the binary IPC boundary without contacting a model.
import type { CanvasRequest } from "../../spaces/sdk";

function frame(ratio: string) {
  const canvas = document.createElement("canvas");
  const [w, h] = ratio.split(":").map(Number);
  canvas.width = 640;
  canvas.height = Math.round((640 * h) / w);
  const ctx = canvas.getContext("2d")!;
  const sky = ctx.createLinearGradient(0, 0, 0, canvas.height);
  sky.addColorStop(0, "#457880");
  sky.addColorStop(1, "#ffd19c");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 640, canvas.height);
  ctx.fillStyle = "#fff3bd";
  ctx.beginPath();
  ctx.arc(430, canvas.height * 0.46, 62, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#234e54";
  ctx.beginPath();
  ctx.moveTo(0, canvas.height * 0.46);
  ctx.lineTo(430, canvas.height * 0.85);
  ctx.lineTo(640, canvas.height * 0.56);
  ctx.lineTo(640, canvas.height);
  ctx.lineTo(0, canvas.height);
  ctx.fill();
  ctx.fillStyle = "white";
  ctx.font = "18px sans-serif";
  ctx.fillText("LOOP  /  演示", 24, canvas.height - 24);
  return canvas;
}

export const mockAigc = {
  aigc_models: () => ["image", "video", "audio"].map((kind) => ({ id: "演示模型", kind, unit: 0, rates: {} })),
  async aigc_generate({ request }: { request: CanvasRequest }) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (request.kind === "video") return new TextEncoder().encode(request.ratio).buffer;
    if (request.kind === "audio") {
      const data = new ArrayBuffer(32044); // two seconds of silence
      const view = new DataView(data);
      const bytes = new Uint8Array(data);
      bytes.set(new TextEncoder().encode("RIFF....WAVEfmt "));
      bytes.set(new TextEncoder().encode("data"), 36);
      for (const [i, v] of [
        [4, 32036],
        [16, 16],
        [20, 65537],
        [24, 8000],
        [28, 16000],
        [32, 1048578],
        [40, 32000],
      ])
        view.setUint32(i, v, true);
      return data;
    }
    const blob = await new Promise<Blob>((resolve) => frame(request.ratio).toBlob((b) => resolve(b!)));
    return blob.arrayBuffer();
  },
  async aigc_video({ id }: { id: string }) {
    const canvas = frame(id);
    const stream = canvas.captureStream(10);
    const rec = new MediaRecorder(stream, { mimeType: "video/webm" });
    const blob = new Promise<Blob>((resolve, reject) => {
      rec.ondataavailable = (e) => resolve(e.data);
      rec.onerror = reject;
    });
    rec.start();
    const ctx = canvas.getContext("2d")!;
    for (let i = 0; i < 12; i++) {
      ctx.fillRect(20 + i * 12, 20, 8, 4);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    rec.stop();
    stream.getTracks().forEach((t) => t.stop());
    return (await blob).arrayBuffer();
  },
};
