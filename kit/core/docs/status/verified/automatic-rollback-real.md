# Automatic rollback (real)

Release 3 with healthz forced to 503 by a production var: API canary never healthy, traffic sent back to the previous version (`auto-rollback` deployment at 100% previous), website not deployed, exit 5 in 142 s
