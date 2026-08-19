#!/usr/bin/env node
import {silenceSqliteWarning} from './quiet.js';

/**
 * Launcher, deliberately thin.
 *
 * `node:sqlite` prints an ExperimentalWarning the moment it is LOADED, and ES
 * modules load the whole graph before any module body runs. So a static import
 * of anything that touches sqlite would emit the warning before the filter
 * could be installed, no matter where the call sits. Installing the filter here
 * and pulling the real CLI in dynamically is what keeps two lines of noise off
 * every single invocation.
 */
silenceSqliteWarning();

const {run} = await import('./cli-main.js');
await run();
