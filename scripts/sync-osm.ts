#!/usr/bin/env bun
/** Run one live OpenStreetMap Overpass sync against the SQLite database, then exit. */
import { createApp } from "../src/app";

const app = createApp();
try {
  const summary = await app.backend.sync("cli");
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 1;
} finally {
  app.close();
}
