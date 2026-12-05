// Loads .env before any other module is evaluated.
//
// ESM evaluates the whole import graph before the importing module's body runs,
// so calling loadDotEnv() from start() was too late: config.js, sign.js and
// ids.js all read process.env at *import* time, which silently ignored every
// key in .env. Import this module first and the environment is complete by the
// time those modules are evaluated.
import { loadDotEnv } from './log.js'

export const dotenvKeys = loadDotEnv()
