import type { Metadata } from "next";
import { paramOf, type RawParams } from "@/lib/params";
import { loadInvoice } from "./data";
import { DraftView } from "./draft";
import { IssuedView } from "./issued";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { invoice } = await loadInvoice(id);
  return { title: invoice.number ? `${invoice.title} ${invoice.number}` : `${invoice.title} (Entwurf) – ${invoice.company.name}` };
}

// Rechnungseditor und Belegansicht unter einer Adresse: Ein Entwurf wird bearbeitet oder als
// Vorschau betrachtet (`?ansicht=vorschau`); ein ausgestellter Beleg zeigt nur noch seinen
// festgehaltenen Stand.
export default async function InvoicePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const file = await loadInvoice(id);
  if (file.invoice.status !== "DRAFT") return <IssuedView file={file} />;
  const view = paramOf(await searchParams, "ansicht", ["bearbeiten", "vorschau"] as const, "bearbeiten");
  return <DraftView file={file} view={view} />;
}
