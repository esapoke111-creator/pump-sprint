// Pump.fun Paper Sprint bot: selective momentum entries with fast exits and guardrail probes.
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit's wire shim, copied
// byte-identical. Deterministic: no clock, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
