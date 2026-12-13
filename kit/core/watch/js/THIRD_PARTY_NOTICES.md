# Third-party notices

## getsentry/sentry-javascript — MIT
Copyright (c) 2012 Functional Software, Inc. dba Sentry

Ported (with a header in each file): stack line parsers and `createStackParser` (`src/core/stack.ts`, which also
derive from TraceKit, MIT, Copyright (c) 2013 Onur Can Cakmak and all TraceKit contributors), error normalisation,
linked errors and debug-id lookup semantics (`src/core/event.ts`), default ignore list and dedupe semantics
(`src/core/client.ts`), browser instrumentation behaviour (`src/browser/instrument.ts`), uncaught-exception exit
semantics (`src/node.ts`), and the bundler debug-id snippet, `//# debugId=` comment and sha256→UUID function
(`src/sourcemaps.ts`).

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice
and this permission notice shall be included in all copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.

## rrweb-io/rrweb (`@rrweb/record`) — MIT
Used as an optional dependency for session replay, not copied.

## GoogleChrome/web-vitals — Apache-2.0
Copyright Google LLC. https://github.com/GoogleChrome/web-vitals
Used as a dependency (`web-vitals/attribution`, 6.2.3) by the lazy browser Web Vitals module, not vendored.
Licensed under the Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0

## PostHog/posthog-js — MIT (heatmap capture logic)
https://github.com/PostHog/posthog-js
Heatmap wire format, click/rage/dead click behaviour and selector strategy in `src/browser/heatmaps.ts`
are independently re-implemented from PostHog's documented MIT heatmap/autocapture semantics; no source is vendored.
Identity, session, pageview and autocapture behaviour (and the `$elements_chain` string format, for query
compatibility) are also re-implemented, not copied. No AGPL code is included.
