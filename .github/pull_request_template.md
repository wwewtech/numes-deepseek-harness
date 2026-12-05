# Pull request

## What changed and why

<!-- One paragraph. Link the issue if there is one. -->

## How it was verified

- [ ] `node tools/check-repo.mjs` passes
- [ ] `npm test` passes (13 tests)
- [ ] If the proxy changed: `node --check tools/numes-free-failover.mjs` passes
- [ ] If docs changed: dated observations are actually from a real run, and EN/RU/zh stay in sync
- [ ] If the free guard changed: explain why no path can reach a paid endpoint

## Safety

- [ ] No key, token, private prompt, or account data in the diff
- [ ] No quota/rate-limit bypass, account automation, or secret logging
- [ ] The `:free` suffix check and `max_price {prompt: 0, completion: 0}` cap remain in force
