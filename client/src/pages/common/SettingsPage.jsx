import { Sun, Moon, Check } from "lucide-react";

const OPTIONS = [
  { id: "light", label: "Light mode", Icon: Sun, text: "Light backgrounds. Best in bright rooms and outdoors." },
  { id: "dark", label: "Dark mode", Icon: Moon, text: "Dark backgrounds. Easier on the eyes at night." },
];

// ---- Settings ----
// Personal preferences for this browser. Appearance is the only one so far; the theme itself lives in theme.js.
export function SettingsPage({ theme, onTheme, guest }) {
  return (
    <div className="dash">
      <section className="panel settings" aria-labelledby="h-appearance">
        <h2 id="h-appearance">Appearance</h2>
        <p className="panel__sub">Choose how RouteWatch looks. The change applies at once, on every page.</p>
        {/* Native radio buttons: arrow keys move between the two choices, and screen readers announce the selected one. */}
        <div className="theme-pick" role="radiogroup" aria-labelledby="h-appearance">
          {OPTIONS.map(({ id, label, Icon, text }) => (
            <label key={id} className={`theme-card${theme === id ? " theme-card--on" : ""}`}>
              <input type="radio" name="theme" value={id} checked={theme === id} onChange={() => onTheme(id)} className="sr-only" />
              <span className={`theme-card__preview theme-card__preview--${id}`} aria-hidden>
                <span className="tp-rail" /><span className="tp-main"><span className="tp-bar" /><span className="tp-card" /><span className="tp-card tp-card--short" /></span>
              </span>
              <span className="theme-card__body">
                <span className="theme-card__title"><Icon size={16} aria-hidden /> {label}
                  <span className="theme-card__check" aria-hidden><Check size={14} /></span></span>
                <span className="muted theme-card__text">{text}</span>
              </span>
            </label>))}
        </div>
        <p className="panel__note">
          {guest ? "Saved in this browser for guest visits." : "Saved in this browser for your account only. Other accounts that sign in here keep their own choice."}
        </p>
      </section>
    </div>
  );
}
