import { runRegexSearch, type RegexSearchJob } from './regexSearchJob';

self.onmessage = ({ data }: MessageEvent<RegexSearchJob>) => self.postMessage(runRegexSearch(data));
self.postMessage('ready');
