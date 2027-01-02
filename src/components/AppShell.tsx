import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { BRAND_NAME, SUPPORT_EMAIL } from "../lib/constants";
import { AccountSwitcher, AccountAvatar, ImpersonationBanner } from "./AccountSwitcher";
import { Icon, type IconName } from "./Icon";
import { NotificationBell } from "./NotificationBell";

export type AppNavItem<K extends string> = {
  key: K;
  label: string;
  icon: IconName;
  group: string;
  /** Small alert when something required is missing (e.g. API token). */
  badge?: string | number | boolean;
};

const NAV_KEY = "capve.nav.collapsed";

function readNavCollapsed(): boolean {
  try {
    return localStorage.getItem(NAV_KEY) === "1";
  } catch {
    return false;
  }
}

/** Dashboard frame: workspace switcher and grouped navigation on the left, content on the right. */
export function AppShell<K extends string>({
  items,
  active,
  email,
  onSignOut,
  title,
  description,
  actions,
  notice,
  setupGuideHref,
  children,
}: {
  items: (AppNavItem<K> & { href: string })[];
  active: K;
  email: string;
  onSignOut: () => void;
  title?: string;
  description?: string;
  actions?: ReactNode;
  notice?: ReactNode;
  /** Discreet re-entry when Getting started is hidden from Tracking nav. */
  setupGuideHref?: string;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(readNavCollapsed);
  const groups = [...new Set(items.map((item) => item.group))];
  useEffect(() => setMenuOpen(false), [active]);

  function toggleNav() {
    setNavCollapsed((collapsed) => {
      const next = !collapsed;
      try {
        localStorage.setItem(NAV_KEY, next ? "1" : "0");
      } catch {
        // Private mode can reject storage; the button still toggles this visit.
      }
      return next;
    });
  }

  return (
    <div className="app-frame">
      <ImpersonationBanner />
      <div className={navCollapsed ? "app-shell is-nav-collapsed" : "app-shell"}>
        <aside className={["app-sidebar", menuOpen ? "is-open" : "", navCollapsed ? "is-collapsed" : ""].filter(Boolean).join(" ")}>
          <div className="app-sidebar-top">
            <Link to="/" className="app-brand" aria-label={`${BRAND_NAME} home`}>
              <img src="/logo.svg" alt="" width={24} height={24} />
              <span className="nav-label">{BRAND_NAME}</span>
            </Link>
            <button
              className="app-menu-toggle"
              type="button"
              aria-label={menuOpen ? "Close navigation" : "Open navigation"}
              aria-expanded={menuOpen}
              aria-controls="app-navigation"
              onClick={() => setMenuOpen(!menuOpen)}
            >
              <Icon name={menuOpen ? "close" : "menu"} size={20} />
            </button>
          </div>
          <div id="app-navigation" className="app-sidebar-body">
            <AccountSwitcher />
            {notice}
            <nav aria-label="Dashboard sections" className="app-nav">
              {groups.map((group) => (
                <div key={group} className="app-nav-group">
                  <p>{group}</p>
                  {items
                    .filter((item) => item.group === group)
                    .map((item) => (
                      <Link
                        key={item.key}
                        to={item.href}
                        onClick={() => setMenuOpen(false)}
                        className={item.key === active ? "app-nav-link is-active" : "app-nav-link"}
                        aria-current={item.key === active ? "page" : undefined}
                        title={navCollapsed ? item.label : undefined}
                      >
                        <span className="app-nav-icon-wrap">
                          <Icon name={item.icon} />
                          {item.badge ? (
                            <span className="app-nav-badge" aria-label="Required credential missing">
                              {typeof item.badge === "boolean" ? "!" : item.badge}
                            </span>
                          ) : null}
                        </span>
                        <span className="nav-label">{item.label}</span>
                      </Link>
                    ))}
                </div>
              ))}
            </nav>
            <div className="app-sidebar-footer">
              <a className="app-nav-link" href={`mailto:${SUPPORT_EMAIL}`} title={navCollapsed ? "Support" : undefined}>
                <Icon name="mail" />
                <span className="nav-label">Support</span>
              </a>
              <Link className="app-nav-link" to="/docs" title={navCollapsed ? "Documentation" : undefined}>
                <Icon name="docs" />
                <span className="nav-label">Documentation</span>
              </Link>
              {setupGuideHref ? (
                <Link className="app-nav-link" to={setupGuideHref} title={navCollapsed ? "Setup guide" : undefined}>
                  <Icon name="docs" />
                  <span className="nav-label">Setup guide</span>
                </Link>
              ) : null}
              <div className="app-user">
                <AccountAvatar label={email} tone="light" />
                <span className="nav-label" title={email}>{email}</span>
                <button type="button" aria-label="Sign out" title="Sign out" onClick={onSignOut}>
                  <Icon name="logout" />
                </button>
              </div>
            </div>
          </div>
        </aside>
        <button
          className="app-nav-collapse"
          type="button"
          aria-label={navCollapsed ? "Show sidebar" : "Hide sidebar"}
          aria-expanded={!navCollapsed}
          aria-controls="app-navigation"
          onClick={toggleNav}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M14.5 6.5 9 12l5.5 5.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <main className="app-main">
          <div className="app-toolbar">
            <NotificationBell />
          </div>
          {(title || description || actions) && (
            <header className="app-page-header">
              {(title || description) && (
                <div className="min-w-0">
                  {title ? <h1>{title}</h1> : null}
                  {description ? <p>{description}</p> : null}
                </div>
              )}
              {actions}
            </header>
          )}
          <div className="app-content">{children}</div>
        </main>
      </div>
    </div>
  );
}
