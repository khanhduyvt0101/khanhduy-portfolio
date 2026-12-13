import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Separator } from "~/components/ui/separator";
import { privacyNote } from "~/lib/privacy.ts";
import { appLinks, webProducts } from "~/lib/profile";

const footerGroups = [
  {
    label: "Apps",
    links: [...appLinks, ...webProducts],
  },
  {
    label: "Connect",
    links: [
      { label: "Email", href: "mailto:khanhduyvt0101@gmail.com" },
      { label: "GitHub", href: "https://github.com/khanhduyvt0101" },
      {
        label: "LinkedIn",
        href: "https://www.linkedin.com/in/buitrongkhanhduy/",
      },
    ],
  },
];

export function SiteFooter(): ReactNode {
  return (
    <footer className="mt-auto px-2 pb-2 sm:px-4 sm:pb-4">
      <div className="glass-frosted container mx-auto grid max-w-7xl gap-8 rounded-2xl px-5 py-9 sm:px-7 md:grid-cols-[1.2fr_repeat(2,minmax(0,1fr))]">
        <div>
          <p className="text-sm font-bold text-foreground">Khanh Duy</p>
          <p className="mt-3 max-w-sm text-muted-foreground text-sm leading-6">
            Product builder in Ho Chi Minh City shipping practical apps for focus, fitness, family logistics, sleep, and
            public Wi-Fi.
          </p>
        </div>
        {footerGroups.map((group) => (
          <nav aria-label={group.label} key={group.label}>
            <h2 className="text-sm font-bold text-foreground">{group.label}</h2>
            <ul className="mt-3 grid gap-2 text-muted-foreground text-sm">
              {group.links.map((link) => (
                <li key={link.href}>
                  <Button asChild className="h-auto p-0" variant="link">
                    <a
                      href={link.href}
                      data-analytics-cta={link.label === "GitHub" ? undefined : `footer:${link.label}`}
                      rel={link.href.startsWith("http") ? "noreferrer" : undefined}
                      target={link.href.startsWith("http") ? "_blank" : undefined}
                    >
                      {link.label}
                    </a>
                  </Button>
                </li>
              ))}
            </ul>
          </nav>
        ))}
        <div className="md:col-span-3">
          <Separator />
          <p className="pt-5 text-muted-foreground text-xs leading-5" id="privacy">
            <span className="font-semibold text-foreground">Privacy.</span> {privacyNote}
          </p>
          <p className="pt-3 text-center text-muted-foreground text-xs">
            Made by Khanh Duy. Ho Chi Minh City, Vietnam.
          </p>
        </div>
      </div>
    </footer>
  );
}
