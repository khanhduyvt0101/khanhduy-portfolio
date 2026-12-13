# Transactional email (real)

Magic-link sign-in for a real address in production through the Worker email binding (sending subdomain onboarded only): delivered to the inbox (not spam) within a minute, DKIM signed `d=<product domain> s=cf-bounce` plus the provider's own signature, spam score 1.4
