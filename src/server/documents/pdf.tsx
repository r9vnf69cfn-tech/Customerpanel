import "server-only";
import path from "node:path";
import { Document, Font, Image, Page, Path, StyleSheet, Svg, Text, View, renderToBuffer } from "@react-pdf/renderer";
import QRCode from "qrcode";
import { db } from "@/lib/db";
import { readStoredFile } from "@/lib/storage";
import type { Style } from "@react-pdf/types";
import type { DocLine, DocumentData } from "@/server/documents/types";

// PDF-Erzeugung für Belege.
//
// Layout: DIN A4 mit Anschriftfeld für Fensterumschläge, Infoblock rechts, Positionen als
// Tabelle, Summenblock, Zahlungsangaben, wiederkehrende Fußzeile mit Seitenzahl. Lange
// Positionstexte umbrechen über Seitengrenzen; kurze Positionen bleiben zusammen.

const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
let fontsReady = false;

function registerFonts() {
  if (fontsReady) return;
  Font.register({
    family: "Instrument Sans",
    fonts: [
      { src: path.join(FONT_DIR, "instrument-sans-latin-400-normal.woff"), fontWeight: 400 },
      { src: path.join(FONT_DIR, "instrument-sans-latin-400-italic.woff"), fontWeight: 400, fontStyle: "italic" },
      { src: path.join(FONT_DIR, "instrument-sans-latin-500-normal.woff"), fontWeight: 500 },
      { src: path.join(FONT_DIR, "instrument-sans-latin-600-normal.woff"), fontWeight: 600 },
      { src: path.join(FONT_DIR, "instrument-sans-latin-700-normal.woff"), fontWeight: 700 },
    ],
  });
  Font.register({ family: "Instrument Serif", src: path.join(FONT_DIR, "instrument-serif-latin-400-normal.woff") });
  // Keine automatische (englische) Silbentrennung. Nur überlange Zeichenfolgen ohne
  // Leerzeichen – Internetadressen, Schlüssel – dürfen umbrechen, damit nichts überläuft.
  Font.registerHyphenationCallback((word) => {
    if (word.length <= 26) return [word];
    const parts: string[] = [];
    for (let i = 0; i < word.length; i += 14) parts.push(word.slice(i, i + 14));
    return parts;
  });
  fontsReady = true;
}

const INK = "#131b2b";
const SOFT = "#3d4658";
const MUTE = "#6b7385";
const LINE = "#d9d4c7";
const WARM = "#fbf9f4";

const s = StyleSheet.create({
  page: { fontFamily: "Instrument Sans", fontSize: 9.5, color: INK, paddingTop: 46, paddingBottom: 104, paddingLeft: 62, paddingRight: 50, lineHeight: 1.45 },
  label: { fontSize: 6.8, letterSpacing: 0.7, textTransform: "uppercase", color: MUTE, fontWeight: 600 },
  brandRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", height: 70 },
  wordmark: { fontSize: 13.5, letterSpacing: -0.2 },
  senderSmall: { fontSize: 7.5, color: MUTE, textAlign: "right", lineHeight: 1.5 },
  addressRow: { flexDirection: "row", justifyContent: "space-between", minHeight: 118 },
  senderLine: { fontSize: 6.5, color: MUTE, borderBottomWidth: 0.5, borderBottomColor: LINE, paddingBottom: 2, marginBottom: 6 },
  recipient: { fontSize: 10.5, lineHeight: 1.4 },
  metaBlock: { width: 190 },
  metaRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 2.6, borderBottomWidth: 0.5, borderBottomColor: LINE },
  metaLabel: { fontSize: 8, color: MUTE },
  metaValue: { fontSize: 8.6, fontWeight: 500, textAlign: "right", maxWidth: 118 },
  title: { fontFamily: "Instrument Serif", fontSize: 27, lineHeight: 1.1, letterSpacing: -0.3 },
  subject: { fontSize: 10.5, fontWeight: 600, marginTop: 5 },
  para: { fontSize: 9.5, lineHeight: 1.55, marginTop: 9 },
  sectionHead: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", marginTop: 20, marginBottom: 5 },
  tableHead: { flexDirection: "row", borderBottomWidth: 0.9, borderBottomColor: INK, paddingBottom: 4 },
  row: { flexDirection: "row", borderBottomWidth: 0.5, borderBottomColor: LINE, paddingVertical: 7 },
  cPos: { width: 22, fontSize: 8.5, color: MUTE },
  cMain: { flexGrow: 1, flexShrink: 1, flexBasis: 0, paddingRight: 12 },
  cQty: { width: 62, textAlign: "right", fontSize: 9 },
  cPrice: { width: 72, textAlign: "right", fontSize: 9 },
  cNet: { width: 78, textAlign: "right", fontSize: 9.5, fontWeight: 500 },
  itemTitle: { fontSize: 10, fontWeight: 600, lineHeight: 1.35 },
  itemDesc: { fontSize: 8.5, color: SOFT, lineHeight: 1.5, marginTop: 2.5 },
  itemNote: { fontSize: 7.8, color: MUTE, marginTop: 3 },
  tag: { fontSize: 6.5, letterSpacing: 0.6, textTransform: "uppercase", fontWeight: 600, marginBottom: 2 },
  totalsWrap: { flexDirection: "row", justifyContent: "flex-end", marginTop: 12 },
  totals: { width: 262 },
  totalRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 3 },
  totalStrong: { borderTopWidth: 0.9, borderTopColor: INK, marginTop: 4, paddingTop: 6 },
  smallTableRow: { flexDirection: "row", justifyContent: "space-between", borderBottomWidth: 0.5, borderBottomColor: LINE, paddingVertical: 4.5 },
  note: { fontSize: 8.3, color: SOFT, lineHeight: 1.5, marginTop: 6 },
  payBox: { marginTop: 18, borderTopWidth: 0.9, borderTopColor: INK, paddingTop: 9, flexDirection: "row", justifyContent: "space-between" },
  footer: { position: "absolute", left: 62, right: 50, bottom: 30, borderTopWidth: 0.5, borderTopColor: LINE, paddingTop: 7, flexDirection: "row", justifyContent: "space-between" },
  footCol: { fontSize: 6.8, color: MUTE, lineHeight: 1.5, maxWidth: 132 },
  // Seitenzahl und Kolumnentitel entstehen je Seite neu (render). Ihre Zeilenhöhe darf nicht von der
  // Seite geerbt werden: Die Bibliothek rechnet einen geerbten Wert bei jeder weiteren Seite erneut
  // mit der Schriftgröße hoch – die Seitenzahl wandert dann aus dem Blatt, ab zwölf Seiten bricht
  // die Erzeugung ab. 0 heißt: natürliche Zeilenhöhe der Schrift.
  pageNo: { position: "absolute", left: 62, right: 50, bottom: 15, fontSize: 6.8, color: MUTE, textAlign: "right", lineHeight: 0 },
  runningHead: { position: "absolute", left: 62, right: 50, top: 22, fontSize: 7, color: MUTE, lineHeight: 0 },
  watermark: { position: "absolute", top: 330, left: 0, right: 0, textAlign: "center", fontSize: 84, fontWeight: 700, opacity: 0.06, transform: "rotate(-28deg)", letterSpacing: 3 },
});

function Signet({ accent, size = 20 }: { accent: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path d="M19 5.5H6.5V12H12" stroke={INK} strokeWidth={3} fill="none" />
      <Path d="M12 12h5.5v6.5H5" stroke={accent} strokeWidth={3} fill="none" />
    </Svg>
  );
}

function Lines({ text, style }: { text: string; style: Style | Style[] }) {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return (
    <>
      {paragraphs.map((p, i) => (
        <Text key={i} style={style}>
          {p}
        </Text>
      ))}
    </>
  );
}

function LineRow({ line, accent }: { line: DocLine; accent: string }) {
  const long = line.description.length > 700;
  const color = line.muted ? MUTE : INK;
  const deduction = line.kind === "DEDUCTION";
  return (
    <View style={[s.row, deduction ? { paddingVertical: 5 } : {}]} wrap={long} minPresenceAhead={30}>
      <Text style={s.cPos}>{line.pos}</Text>
      <View style={s.cMain}>
        {line.tag ? <Text style={[s.tag, { color: line.muted ? MUTE : accent }]}>{line.tag}</Text> : null}
        <Text style={[s.itemTitle, { color }, deduction ? { fontWeight: 400, fontSize: 9.5 } : {}]}>{line.title}</Text>
        {line.description ? <Text style={[s.itemDesc, line.muted ? { color: MUTE } : {}]}>{line.description}</Text> : null}
        {line.note ? <Text style={s.itemNote}>{line.note}</Text> : null}
      </View>
      <Text style={[s.cQty, { color }]}>{line.quantity ? `${line.quantity} ${line.unit}`.trim() : ""}</Text>
      <View style={s.cPrice}>
        <Text style={{ color, textAlign: "right", fontSize: 9 }}>{line.unitPrice}</Text>
        {line.discount ? <Text style={{ fontSize: 7.5, color: MUTE, textAlign: "right" }}>− {line.discount} Rabatt</Text> : null}
      </View>
      <View style={s.cNet}>
        <Text style={{ color, textAlign: "right", fontSize: 9.5, fontWeight: 500 }}>{line.net}</Text>
        {line.taxRate ? <Text style={{ fontSize: 7.2, color: MUTE, textAlign: "right" }}>{line.taxRate}</Text> : null}
      </View>
    </View>
  );
}

function DocumentPdf({ doc, logo, qr }: { doc: DocumentData; logo: { data: Buffer; format: "png" | "jpg" } | null; qr: string | null }) {
  const a = doc.agency;
  const accent = /^#[0-9a-f]{6}$/i.test(a.accentColor) ? a.accentColor : "#1F45C9";
  const [first, ...rest] = a.name.split(" ");
  const headline = doc.number ? `${doc.title} ${doc.number}` : doc.title;
  return (
    <Document title={headline} author={a.legalName || a.name} creator={a.name} producer={a.name} language="de-DE">
      <Page size="A4" style={[s.page, a.paperTone === "warm" ? { backgroundColor: WARM } : {}]}>
        {doc.watermark ? (
          <Text style={[s.watermark, { color: accent }]} fixed>
            {doc.watermark.toUpperCase()}
          </Text>
        ) : null}
        <Text
          style={s.runningHead}
          fixed
          render={({ pageNumber }) => (pageNumber > 1 ? `${headline}  ·  ${a.legalName || a.name}` : "")}
        />

        <View style={s.brandRow}>
          {logo ? (
            // eslint-disable-next-line jsx-a11y/alt-text
            <Image src={logo} style={{ height: 30, maxWidth: 190, objectFit: "contain", objectPosition: "left" }} />
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              {a.showSignet ? <Signet accent={accent} size={21} /> : null}
              <Text style={[s.wordmark, { marginLeft: a.showSignet ? 7 : 0 }]}>
                <Text style={{ fontWeight: 600 }}>{first}</Text>
                {rest.length ? <Text style={{ color: SOFT }}> {rest.join(" ")}</Text> : null}
              </Text>
            </View>
          )}
          <View>
            <Text style={s.senderSmall}>{a.legalName || a.name}</Text>
            <Text style={s.senderSmall}>{a.street}</Text>
            <Text style={s.senderSmall}>
              {a.zip} {a.city}
            </Text>
            {a.phone ? <Text style={s.senderSmall}>{a.phone}</Text> : null}
            {a.email ? <Text style={s.senderSmall}>{a.email}</Text> : null}
          </View>
        </View>

        <View style={s.addressRow}>
          <View style={{ width: 228 }}>
            <Text style={s.senderLine}>
              {[a.legalName || a.name, a.street, `${a.zip} ${a.city}`].filter((v) => v.trim()).join(" · ")}
            </Text>
            {doc.recipientLines.map((line, i) => (
              <Text key={i} style={[s.recipient, i === 0 ? { fontWeight: 600 } : {}]}>
                {line}
              </Text>
            ))}
          </View>
          <View style={s.metaBlock}>
            {doc.meta.map((m, i) => (
              <View key={i} style={s.metaRow}>
                <Text style={s.metaLabel}>{m.label}</Text>
                <Text style={s.metaValue}>{m.value}</Text>
              </View>
            ))}
          </View>
        </View>

        <View style={{ marginTop: 26 }}>
          <Text style={s.title}>{headline}</Text>
          {doc.subject ? <Text style={s.subject}>{doc.subject}</Text> : null}
        </View>

        {doc.salutation ? <Text style={[s.para, { marginTop: 16 }]}>{doc.salutation}</Text> : null}
        {doc.intro ? <Lines text={doc.intro} style={s.para} /> : null}

        {doc.sections.map((section, si) => (
          <View key={si}>
            <View style={s.sectionHead} minPresenceAhead={70}>
              <Text style={s.label}>{section.heading ?? "Leistungen"}</Text>
              {section.hint ? <Text style={{ fontSize: 7.5, color: MUTE, maxWidth: 300, textAlign: "right" }}>{section.hint}</Text> : null}
            </View>
            <View style={s.tableHead} minPresenceAhead={50}>
              <Text style={[s.cPos, s.label]}>Pos.</Text>
              <Text style={[s.cMain, s.label]}>Leistung</Text>
              <Text style={[s.cQty, s.label]}>Menge</Text>
              <Text style={[s.cPrice, s.label]}>Einzelpreis</Text>
              <Text style={[s.cNet, s.label]}>Netto</Text>
            </View>
            {section.lines.map((line, li) => (
              <LineRow key={li} line={line} accent={accent} />
            ))}
          </View>
        ))}

        {doc.totals.map((block, bi) => (
          <View key={bi} style={s.totalsWrap} wrap={false}>
            <View style={s.totals}>
              {block.heading ? <Text style={[s.label, { marginBottom: 3 }]}>{block.heading}</Text> : null}
              {block.rows.map((row, ri) => (
                <View key={ri} style={[s.totalRow, row.strong ? s.totalStrong : {}]}>
                  <Text style={{ fontSize: row.strong ? 10.5 : 9, fontWeight: row.strong ? 700 : 400, color: row.muted ? MUTE : INK, maxWidth: 170 }}>{row.label}</Text>
                  <Text style={{ fontSize: row.strong ? 11.5 : 9, fontWeight: row.strong ? 700 : 500, color: row.muted ? MUTE : INK }}>{row.value}</Text>
                </View>
              ))}
            </View>
          </View>
        ))}

        {doc.tables.map((table, ti) => (
          <View key={ti} style={{ marginTop: 20 }} wrap={table.rows.length > 8}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", borderBottomWidth: 0.9, borderBottomColor: INK, paddingBottom: 4 }}>
              <Text style={s.label}>{table.heading}</Text>
              {table.hint ? <Text style={{ fontSize: 7.5, color: MUTE, maxWidth: 320, textAlign: "right" }}>{table.hint}</Text> : null}
            </View>
            {table.rows.map((row, ri) => (
              <View key={ri} style={s.smallTableRow} wrap={false}>
                <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, paddingRight: 12 }}>
                  <Text style={{ fontSize: 9, fontWeight: 500 }}>{row.label}</Text>
                  {row.detail ? <Text style={{ fontSize: 8, color: MUTE, marginTop: 1 }}>{row.detail}</Text> : null}
                </View>
                <Text style={{ fontSize: 9, fontWeight: 500, textAlign: "right", maxWidth: 200 }}>{row.value}</Text>
              </View>
            ))}
          </View>
        ))}

        {doc.notes.length ? (
          <View style={{ marginTop: 14 }}>
            {doc.notes.map((n, i) => (
              <Text key={i} style={s.note}>
                {n}
              </Text>
            ))}
          </View>
        ) : null}

        {doc.payment ? (
          <View style={s.payBox} wrap={false}>
            <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, paddingRight: 16 }}>
              <Text style={{ fontSize: 10.5, fontWeight: 600, marginBottom: 6 }}>{doc.payment.headline}</Text>
              {doc.payment.rows.map((row, i) => (
                <View key={i} style={{ flexDirection: "row", paddingVertical: 1.6 }}>
                  <Text style={{ width: 104, fontSize: 8.3, color: MUTE }}>{row.label}</Text>
                  <Text style={{ fontSize: 8.8, fontWeight: 500, flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>{row.value}</Text>
                </View>
              ))}
            </View>
            {qr ? (
              <View style={{ alignItems: "center", width: 78 }}>
                {/* eslint-disable-next-line jsx-a11y/alt-text */}
                <Image src={qr} style={{ width: 70, height: 70 }} />
                <Text style={{ fontSize: 6.2, color: MUTE, marginTop: 3, textAlign: "center", lineHeight: 1.25 }}>Überweisen per Code</Text>
                <Text style={{ fontSize: 6.2, color: MUTE, textAlign: "center", lineHeight: 1.25 }}>in der Banking-App</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {doc.outro ? <Lines text={doc.outro} style={[s.para, { marginTop: 14 }]} /> : null}
        {doc.closing ? (
          <View wrap={false} style={{ marginTop: 14 }}>
            <Lines text={doc.closing} style={{ fontSize: 9.5, lineHeight: 1.55 }} />
          </View>
        ) : null}

        <View style={s.footer} fixed>
          <Text style={s.footCol}>
            {[a.legalName || a.name, a.street, `${a.zip} ${a.city}`.trim(), a.country !== "Deutschland" ? a.country : ""].filter(Boolean).join("\n")}
          </Text>
          <Text style={s.footCol}>{[a.phone, a.email, a.website].filter(Boolean).join("\n")}</Text>
          <Text style={s.footCol}>
            {[a.bankName, a.iban ? `IBAN ${a.iban}` : "", a.bic ? `BIC ${a.bic}` : "", a.accountHolder && a.accountHolder !== (a.legalName || a.name) ? a.accountHolder : ""]
              .filter(Boolean)
              .join("\n")}
          </Text>
          <Text style={s.footCol}>
            {[
              a.registerCourt || a.registerNumber ? `${a.registerCourt} ${a.registerNumber}`.trim() : "",
              a.vatId ? `USt-IdNr. ${a.vatId}` : a.taxNumber ? `Steuernr. ${a.taxNumber}` : "",
              a.managingDirectors ? `Geschäftsführung: ${a.managingDirectors}` : "",
              a.footerNote,
            ]
              .filter(Boolean)
              .join("\n")}
          </Text>
        </View>
        <Text style={s.pageNo} fixed render={({ pageNumber, totalPages }) => `Seite ${pageNumber} von ${totalPages}`} />
      </Page>
    </Document>
  );
}

async function loadLogo(fileId: string | null): Promise<{ data: Buffer; format: "png" | "jpg" } | null> {
  if (!fileId) return null;
  try {
    const file = await db.fileAsset.findUnique({ where: { id: fileId } });
    if (!file || file.deletedAt) return null;
    const format = file.mimeType === "image/png" ? "png" : file.mimeType === "image/jpeg" ? "jpg" : null;
    if (!format) return null;
    return { data: await readStoredFile(file.storageKey), format };
  } catch {
    return null; // Fehlt die Datei, erscheint die Wortmarke statt eines kaputten Belegs.
  }
}

/** Rendert einen Beleg als PDF. */
export async function renderDocumentPdf(doc: DocumentData): Promise<Buffer> {
  registerFonts();
  const logo = await loadLogo(doc.agency.logoFileId);
  const qr = doc.payment?.epc ? await QRCode.toDataURL(doc.payment.epc, { errorCorrectionLevel: "M", margin: 0, scale: 6 }) : null;
  return renderToBuffer(<DocumentPdf doc={doc} logo={logo} qr={qr} />);
}

/** Dateiname eines Belegs, z. B. „Rechnung RE-2026-0004.pdf“. */
export function documentFileName(doc: Pick<DocumentData, "title" | "number">, extension = "pdf"): string {
  return `${doc.title}${doc.number ? ` ${doc.number}` : " Entwurf"}.${extension}`.replace(/[\\/:*?"<>|]/g, "-");
}
