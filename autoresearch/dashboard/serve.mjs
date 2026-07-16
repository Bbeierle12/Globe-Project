#!/usr/bin/env node
// Minimal static server for the autoresearch dashboard. Serves index.html and the
// live status.json copy the harness writes next to it. No dependencies.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DIR, "../..");
const PORT = process.env.PORT || 4173;

const TYPES = { ".html": "text/html", ".json": "application/json", ".js": "text/javascript", ".css": "text/css" };

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent((req.url || "/").split("?")[0]);
  if (rel === "/") rel = "/index.html";
  // Always serve the freshest status.json straight from autoresearch/status.json.
  let file = rel === "/status.json"
    ? path.join(ROOT, "autoresearch/status.json")
    : path.join(DIR, rel);
  if (!file.startsWith(DIR) && rel !== "/status.json") { res.writeHead(403); return res.end("forbidden"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { "content-type": "application/json" }); return res.end("{}"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Autoresearch dashboard: http://localhost:${PORT}`);
  console.log("(leave running; it reads autoresearch/status.json live)");
});
