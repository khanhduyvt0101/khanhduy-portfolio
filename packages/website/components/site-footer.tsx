import { product } from "@khanhduy-portfolio/util/product";
import { Link } from "react-router";

export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-6 text-sm text-muted-foreground">
        <p>
          &copy; {new Date().getFullYear()} {product.company}
        </p>
        <nav aria-label="Legal" className="flex gap-4">
          <Link to="/privacy">Privacy</Link>
          <Link to="/terms">Terms</Link>
        </nav>
      </div>
    </footer>
  );
}
