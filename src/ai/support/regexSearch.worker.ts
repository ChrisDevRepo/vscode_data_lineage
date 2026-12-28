import { parentPort, workerData } from 'node:worker_threads';
import { runRegexSearch } from './regexSearchJob';

parentPort?.postMessage(runRegexSearch(workerData));
