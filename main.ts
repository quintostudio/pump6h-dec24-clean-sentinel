import { runBot } from './vendor/makefun-bot.ts';
import { createCleanPumpStrategy } from './strategy.ts';

await runBot(createCleanPumpStrategy());
