import { Icon } from "@/components/ui/icons";
import { Avatar } from "@/components/ui/person";

export interface ContactPersonView {
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
}

/** Wer beim Kunden ans Telefon geht: Projektleitung des Auftrags, sonst die Agentur selbst. */
export function ContactBlock({ person, agency, heading = "Ihre Ansprechperson" }: { person: ContactPersonView | null; agency: { name: string; email: string | null; phone: string | null }; heading?: string }) {
  const name = person?.name ?? agency.name;
  const email = person?.email ?? agency.email;
  const phone = person?.phone ?? agency.phone;
  return (
    <section aria-label={heading}>
      <h2 className="label">{heading}</h2>
      <div className="mt-2 flex items-center gap-3">
        <Avatar name={name} size={38} tone="ink" />
        <div className="min-w-0">
          <p className="font-semibold text-ink [overflow-wrap:anywhere]">{name}</p>
          <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{person ? [person.title, agency.name].filter(Boolean).join(" · ") : "Agentur"}</p>
        </div>
      </div>
      <ul className="mt-3 space-y-1.5 text-base">
        {email && (
          <li>
            <a href={`mailto:${email}`} className="inline-flex max-w-full items-start gap-2 text-ink-soft hover:text-ink">
              <Icon name="mail" size={15} className="mt-[3px] flex-none text-ink-mute" />
              <span className="min-w-0 underline decoration-line-strong underline-offset-4 [overflow-wrap:anywhere]">{email}</span>
            </a>
          </li>
        )}
        {phone && (
          <li>
            <a href={`tel:${phone.replace(/[^\d+]/g, "")}`} className="inline-flex items-start gap-2 text-ink-soft hover:text-ink">
              <Icon name="phone" size={15} className="mt-[3px] flex-none text-ink-mute" />
              <span className="num underline decoration-line-strong underline-offset-4">{phone}</span>
            </a>
          </li>
        )}
      </ul>
    </section>
  );
}
