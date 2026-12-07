"use client";

import Link from "next/link";
import { ArrowLeft, Code2, EyeOff, LockKeyhole, Server, ShieldCheck, Trash2 } from "lucide-react";
import type { UiLanguage } from "@/lib/ui-language";
import { useUiLanguage } from "@/lib/use-ui-language";
import { LanguageSwitch } from "../language-switch";

const privacyCopy = {
  de: {
    back: "Zurück zu Sendebude",
    languageLabel: "Sprache wählen",
    kicker: "Sicherheit & Transparenz",
    title: "Datenschutz",
    intro: "Unsere Intention ist ein einfacher und datensparsamer Dateiversand. Du sollst nachvollziehen können, was mit deinen Daten passiert – ohne Registrierung, Werbung oder externe Analyse-Tracker.",
    encryptionTitle: "Ende-zu-Ende verschlüsselt",
    encryptionBody: "Dateiinhalte, Dateinamen und Notizen werden bereits in deinem Browser verschlüsselt. Der Schlüssel bleibt im Freigabelink und wird nicht an den Server übertragen. Der Server kann diese Inhalte ohne Schlüssel nicht lesen; zusätzlich fallen die unten genannten Betriebsdaten an.",
    storageTitle: "Speicherung und Löschung",
    storageBody: "Du bestimmst eine Laufzeit von 1, 3 oder 7 Tagen. Nach dem Ablauf ist der Link gesperrt. Die verschlüsselten Dateien und Betriebsdaten bleiben noch fünf Tage in der privaten Verwaltung und werden danach durch die regelmäßige Löschroutine endgültig entfernt. Die Verwaltung kann aktive Freigaben um drei Tage verlängern und abgelaufene Freigaben während dieser fünf Tage für weitere drei Tage freigeben. Mit dem privaten Löschlink kannst du neue Freigaben vorher löschen. Dafür speichert der Server nur einen Hash der separaten Löschberechtigung; diese selbst wird erst bei einer bestätigten Löschanfrage übertragen. Bereits heruntergeladene Kopien bleiben beim Empfänger. Abgebrochene, unvollständige Uploads werden ebenfalls automatisch bereinigt.",
    germanyTitle: "Hosted in Germany",
    germanyBody: "Die Dateien werden auf unserem Server in Berlin, Deutschland, gespeichert. Für die Übertragung wird eine verschlüsselte HTTPS-Verbindung verwendet.",
    visibleTitle: "Technisch sichtbare Daten",
    visibleBody: "Für Betrieb und Missbrauchsschutz verarbeitet der Dienst notwendige technische Daten wie IP-Adresse auf Netzwerkebene, Zeitpunkt, Dateianzahl, Größen, Ablaufdatum sowie Fassung, Sprache und Bestätigungszeitpunkt der beim Upload akzeptierten Nutzungsbedingungen. Die Zustimmungsangaben werden zusammen mit der Übertragung gelöscht. Der Dateiinhalt bleibt verschlüsselt.",
    localTitle: "Keine externen Tracker",
    localBody: "Die Seite verwendet keine Werbe- oder externen Analyse-Tracker. Unter jeder Freigabe kann die private Verwaltung bei Downloads per Mouseover eine grobe geografische Zuordnung (Bundesland, soweit verfügbar, sonst Land), den jeweiligen Zähler sowie Datum und Uhrzeit des letzten Download-Starts anzeigen. Die vertrauenswürdig übermittelte Client-IP wird dafür nur während der Anfrage lokal nachgeschlagen; im Freigabe-Manifest werden für höchstens 128 Gebiete ausschließlich ISO-Länder-/Regionscodes, Zähler und der auf eine Minute gerundete letzte Download-Startzeitpunkt je Gebiet gespeichert und mit der Freigabe gelöscht. Wird diese Grenze erreicht, weist die Verwaltung darauf hin. VPNs, Mobilfunknetze und IPv6 können die Zuordnung ungenau machen. Es werden keine IP-Adressen, Cookies, User-Agents oder vollständigen Referrer-URLs gespeichert. Der Browser speichert die Sprachauswahl und bei Bedarf tablokale Informationen zur Upload-Wiederaufnahme, einschließlich Schlüsselmaterial und separater Löschberechtigung. Nach jedem Upload kannst du freiwillig genau diese Freigabe auf dem Gerät merken: höchstens fünf Freigabe- und private Löschlinks inklusive Schlüssel, Speicher- und Ablaufdatum in localStorage, ohne Dateien oder Dateinamen. Diese Liste wird nicht an den Server übertragen oder synchronisiert. Andere mit Zugriff auf das Browserprofil können damit Dateien öffnen und löschen; nutze die Funktion nicht auf gemeinsam genutzten Geräten. Du kannst Einträge jederzeit nur lokal entfernen. Abgelaufene Einträge werden beim nächsten Seitenbesuch oder während der Nutzung entfernt; ohne Seitenbesuch kann der Browserspeicher länger bestehen bleiben. Die separate, bestätigte Serverlöschung nutzt den privaten Löschlink. QR-Code und Sammel-ZIP entstehen lokal auf deinem Gerät. Bei einer Anmeldung in der Verwaltung kommt ein notwendiges, auf zwei Stunden begrenztes Sitzungscookie hinzu.",
    sourceTitle: "Open Source",
    sourceBody: "Der Quellcode von Sendebude ist öffentlich. Du kannst die Umsetzung, Sicherheitsmaßnahmen und Änderungen jederzeit auf GitHub prüfen.",
    sourceStatus: "Quellcode auf GitHub",
  },
  en: {
    back: "Back to Sendebude",
    languageLabel: "Choose language",
    kicker: "Security & transparency",
    title: "Privacy",
    intro: "Our intention is simple, privacy-friendly file sharing. You should be able to understand what happens to your data — without registration, advertising, or external analytics trackers.",
    encryptionTitle: "End-to-end encrypted",
    encryptionBody: "File contents, file names, and notes are encrypted in your browser. The key remains in the share link and is not sent to the server. The server cannot read these contents without the key; the operational data listed below is processed separately.",
    storageTitle: "Storage and deletion",
    storageBody: "You choose a lifetime of 1, 3, or 7 days. After expiry, the link is blocked. Encrypted files and operational data remain in the private administration area for five more days, then recurring cleanup permanently removes them. Administrators can extend active shares by three days and reactivate expired shares for three days during this retention period. New shares can be deleted earlier using the private deletion link. The server stores only a hash of the separate deletion credential; the credential itself is transmitted only when deletion is confirmed. Previously downloaded copies remain with recipients. Cancelled and incomplete uploads are cleaned up automatically as well.",
    germanyTitle: "Hosted in Germany",
    germanyBody: "Files are stored on our server in Berlin, Germany. Transfers use an encrypted HTTPS connection.",
    visibleTitle: "Operational data",
    visibleBody: "For operation and abuse prevention, the service processes necessary technical data such as the IP address at network level, time, file count, sizes, expiry date, and the version, language and confirmation time of the Terms accepted when uploading. The acceptance record is deleted together with the transfer. File contents remain encrypted.",
    localTitle: "No external trackers",
    localBody: "The site does not use advertising or external analytics trackers. Under each share, the private administration area can show a coarse geographic location for downloads via mouseover (state/region where available, otherwise country), its counter, and the date and time of the latest download start. The trusted client IP is looked up locally only during the request; for up to 128 regions, the share manifest stores only ISO country/region codes, counters, and the latest download-start timestamp per region rounded to one minute, all of which are deleted with the share. The administration area shows a notice if this limit is reached. VPNs, mobile networks, and IPv6 can make the result inaccurate. No IP addresses, cookies, user agents, or full referrer URLs are stored. The browser stores your language choice and, when needed, tab-local upload-resume information, including key material and the separate deletion credential. After each upload, you may choose to remember that specific share on this device: up to five share and private deletion links including keys, save dates and expiry dates in localStorage, without files or file names. This list is not sent to the server or synced. Others with access to the browser profile can open and delete these files; do not use this feature on shared devices. Entries can be removed locally at any time. Expired entries are removed on your next visit or while the page is in use; browser storage may persist longer if you do not revisit. Separate, confirmed server deletion uses the private deletion link. QR codes and combined ZIP archives are created locally on your device. Signing in to the administration area additionally sets a necessary session cookie limited to two hours.",
    sourceTitle: "Open source",
    sourceBody: "Sendebude's source code is public. You can inspect the implementation, security measures, and changes on GitHub at any time.",
    sourceStatus: "Source code on GitHub",
  },
} as const;

export function PrivacyContent({ initialLanguage }: { initialLanguage: UiLanguage }) {
  const [language, changeLanguage] = useUiLanguage(initialLanguage);
  const copy = privacyCopy[language];

  return (
    <main className="privacy-page">
      <header className="privacy-header">
        <Link className="privacy-back" href="/"><ArrowLeft size={16} aria-hidden="true" />{copy.back}</Link>
        <LanguageSwitch language={language} label={copy.languageLabel} onChange={changeLanguage} />
      </header>

      <section className="privacy-shell">
        <div className="privacy-title-icon"><ShieldCheck size={27} aria-hidden="true" /></div>
        <p className="privacy-kicker">{copy.kicker}</p>
        <h1>{copy.title}</h1>
        <p className="privacy-intro">{copy.intro}</p>

        <div className="privacy-grid">
          <article className="privacy-card">
            <div className="privacy-card-icon"><LockKeyhole size={20} aria-hidden="true" /></div>
            <h2>{copy.encryptionTitle}</h2>
            <p>{copy.encryptionBody}</p>
          </article>
          <article className="privacy-card">
            <div className="privacy-card-icon"><Trash2 size={20} aria-hidden="true" /></div>
            <h2>{copy.storageTitle}</h2>
            <p>{copy.storageBody}</p>
          </article>
          <article className="privacy-card">
            <div className="privacy-card-icon"><Server size={20} aria-hidden="true" /></div>
            <h2>{copy.germanyTitle}</h2>
            <p>{copy.germanyBody}</p>
          </article>
          <article className="privacy-card">
            <div className="privacy-card-icon"><EyeOff size={20} aria-hidden="true" /></div>
            <h2>{copy.visibleTitle}</h2>
            <p>{copy.visibleBody}</p>
          </article>
          <article className="privacy-card">
            <div className="privacy-card-icon"><ShieldCheck size={20} aria-hidden="true" /></div>
            <h2>{copy.localTitle}</h2>
            <p>{copy.localBody}</p>
          </article>
          <article className="privacy-card">
            <div className="privacy-card-icon"><Code2 size={20} aria-hidden="true" /></div>
            <h2>{copy.sourceTitle}</h2>
            <p>{copy.sourceBody}</p>
            <Link
              className="privacy-status"
              href="https://github.com/bronsii/share"
              target="_blank"
              rel="noreferrer"
            >
              {copy.sourceStatus}
            </Link>
          </article>
        </div>
      </section>
    </main>
  );
}
