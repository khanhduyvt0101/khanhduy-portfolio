# Web deploy on the real host (throwaway product on a Cloudflare account, deleted after)

First production deploy of API + website with custom domains, D1 restore bookmark before migrations, `0000_init` applied; preview slot `pr1` (own Workers, domains, preview D1 only; smoke 12/12); production smoke 12/12 in 2.2 s with health/smoke resolving over DNS-over-HTTPS while the machine's resolver still answered ENOTFOUND
