import { createServer } from "http";
import app from "./app";
import { logger } from "./lib/logger";
import { attachGrokRealtimeProxy } from "./websocket/grokRealtime";
import {
  CAPTURE_STREAM_PATH,
  attachCaptureStreamServer,
} from "./websocket/captureStream";

// Render (and most platforms) inject PORT automatically.
// Default to 3000 for local dev so the server starts without extra env setup.
const rawPort = process.env["PORT"] ?? "3000";
const port = Number(rawPort);
if (Number.isNaN(port) || port <= 0) throw new Error(`Invalid PORT value: "${rawPort}"`);

const httpServer = createServer(app);
attachGrokRealtimeProxy(httpServer, { destroyUnknownPaths: false });
attachCaptureStreamServer(httpServer, { destroyUnknownPaths: false });

// Cleanly reject any WebSocket upgrade on unknown paths.
httpServer.on("upgrade", (req, socket) => {
  const pathname = req.url?.split("?")[0];
  if (pathname !== "/api/grok-live" && pathname !== CAPTURE_STREAM_PATH) {
    socket.destroy();
  }
});

httpServer.listen(port, () => {
  logger.info({ port }, "Server listening");
});
