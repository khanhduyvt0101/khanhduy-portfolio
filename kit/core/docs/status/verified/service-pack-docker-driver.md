# Service pack, docker driver (2026-12-02, Docker 29.5.2 on this Mac, `DEPLOY_ROOT` in a scratch dir)

Rendered `kitdemo` (web + service), three commits released with `deploy.ts production --yes --driver docker`: v1 built and started in blue, healthy, live (29 s); v2 in green, blue stopped, live; v3 whose `/healthz` turns 503 after 12 s: switched to blue, verify saw 3 failed checks, started green (v2) again and stopped blue, exit 5 (36 s), v2 answering on 8081. Every container, image and network it created was removed after
