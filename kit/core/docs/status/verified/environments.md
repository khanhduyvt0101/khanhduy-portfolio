# Environments

`core/config/contract.test.ts`: four names resolve, a missing value and every old alias are `unknown`, a deploy target is never implicit. On a rendered product: the web, service and discord deploy scripts exit 1 without a target and plan with `production --dry-run`; a bare deploy command of the hosting tool in the server package stops for lack of an entry point; health tests assert `product`, `env`, `release`
