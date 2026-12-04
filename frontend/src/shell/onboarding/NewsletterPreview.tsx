// The Updates step's right half: the email it signs you up for, DRAWN (no
// clip: there is no product screen for a newsletter). One message in the
// clips' own window (`.ob-window`): who it is from, a subject, and three new
// apps, each an icon, a name, a line and an Install pill. The "to" line is
// the address in the field, so the picture answers "what will I get, where".
// The apps are illustrative, not a feed. Styles: styles/onboarding.css
// `.ob-mail*`.
import { memo } from "react";
import { FileSpreadsheet, Mic, Plane, type LucideIcon } from "lucide-react";

const APPS: readonly { icon: LucideIcon; name: string; line: string }[] = [
  { icon: Plane, name: "Flight Radar", line: "Live planes over any city, on a map" },
  { icon: FileSpreadsheet, name: "Receipt Sorter", line: "A folder of receipts into one spreadsheet" },
  { icon: Mic, name: "Meeting Notes", line: "Any recording, transcribed and summed up" },
];

export const NewsletterPreview = memo(function NewsletterPreview({ to }: { to: string }) {
  return (
    <div className="ob-window ob-home-stage">
      <div className="ob-mail">
        <div className="ob-mail-card">
          <div className="ob-mail-from">
            <span className="ob-mail-mark">F</span>
            <span className="ob-mail-who">
              <b>Fused</b>
              <span>to {to || "you"}</span>
            </span>
          </div>
          <div className="ob-mail-subject">New apps this week</div>
          <div className="ob-mail-lead">Three apps from the community, ready to install.</div>
          <ul className="ob-mail-apps">
            {APPS.map(({ icon: Icon, name, line }) => (
              <li key={name}>
                <span className="ob-mail-icon">
                  <Icon aria-hidden />
                </span>
                <span className="ob-mail-text">
                  <b>{name}</b>
                  <span>{line}</span>
                </span>
                <span className="ob-mail-install">Install</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
});
