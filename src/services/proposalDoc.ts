// Word (.docx) export for proposals and client reports.
import { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle, ShadingType } from 'docx';
import { Plan, totals } from './planner';

export interface QuoteOptions { companyName?: string; dayRate?: number; currency?: string; hoursPerDay?: number; contactEmail?: string; date?: string; }

export function quote(plan: Plan, o: QuoteOptions) {
  const t = totals(plan);
  const hpd = o.hoursPerDay && o.hoursPerDay > 0 ? o.hoursPerDay : 8;
  const rate = o.dayRate && o.dayRate > 0 ? o.dayRate : 0;
  const daysLow = t.low / hpd, daysHigh = t.high / hpd;
  return { ...t, hoursPerDay: hpd, dayRate: rate, currency: o.currency || 'INR', daysLow, daysHigh, priceLow: Math.round(daysLow * rate), priceHigh: Math.round(daysHigh * rate) };
}

export function money(n: number, currency = 'INR') {
  try { return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n); }
  catch { return `${currency} ${Math.round(n).toLocaleString('en-IN')}`; }
}

const p = (text: string, opts: { bold?: boolean; size?: number; color?: string; after?: number } = {}) =>
  new Paragraph({ spacing: { after: opts.after ?? 120 }, children: [new TextRun({ text, bold: opts.bold, size: opts.size ?? 22, color: opts.color })] });
const h = (text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel] = HeadingLevel.HEADING_2) => new Paragraph({ heading: level, spacing: { before: 280, after: 120 }, children: [new TextRun({ text })] });
const bullets = (items: string[]) => items.map(i => new Paragraph({ bullet: { level: 0 }, spacing: { after: 60 }, children: [new TextRun({ text: i, size: 22 })] }));

function table(head: string[], rows: string[][], widths: number[]) {
  const border = { style: BorderStyle.SINGLE, size: 4, color: 'D0D5DD' };
  const borders = { top: border, bottom: border, left: border, right: border };
  const cell = (text: string, w: number, header = false, right = false) => new TableCell({
    width: { size: w, type: WidthType.PERCENTAGE }, borders,
    shading: header ? { type: ShadingType.CLEAR, color: 'auto', fill: 'F2F4F7' } : undefined,
    margins: { top: 60, bottom: 60, left: 100, right: 100 },
    children: [new Paragraph({ alignment: right ? AlignmentType.RIGHT : AlignmentType.LEFT, children: [new TextRun({ text, bold: header, size: 20 })] })],
  });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ tableHeader: true, children: head.map((x, i) => cell(x, widths[i], true, i > 0 && i >= head.length - 2)) }),
      ...rows.map(r => new TableRow({ children: r.map((x, i) => cell(x, widths[i], false, i > 0 && i >= r.length - 2)) })),
    ],
  });
}

export async function proposalDocx(plan: Plan, o: QuoteOptions): Promise<Buffer> {
  const q = quote(plan, o);
  const cur = q.currency;
  const company = o.companyName || 'Our team';
  const children: any[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, spacing: { after: 120 }, children: [new TextRun({ text: plan.title })] }),
    p(`Proposal${plan.clientName ? ` for ${plan.clientName}` : ''} from ${company}${o.date ? ` · ${o.date}` : ''}`, { color: '667085' }),
    h('Summary'), p(plan.summary),
    h('Estimate'),
    table(['', 'Low', 'High'], [
      ['Effort (hours)', String(q.low), String(q.high)],
      [`Effort (days of ${q.hoursPerDay} hours)`, q.daysLow.toFixed(1), q.daysHigh.toFixed(1)],
      ...(q.dayRate ? [[`Price at ${money(q.dayRate, cur)} a day`, money(q.priceLow, cur), money(q.priceHigh, cur)]] : []),
    ], [60, 20, 20]),
    p('The range reflects open questions below. We confirm a fixed price once they are answered.', { color: '667085', size: 20 }),
    h('Effort by role'),
    table(['Role', 'Low (hours)', 'High (hours)'], Object.entries(q.byRole).sort((a, b) => b[1].high - a[1].high).map(([r, v]) => [r, String(v.low), String(v.high)]), [60, 20, 20]),
    h('Scope'),
  ];
  for (const m of plan.modules) {
    children.push(h(m.name, HeadingLevel.HEADING_3));
    if (m.summary) children.push(p(m.summary));
    const rows: string[][] = [];
    for (const s of m.stories) for (const t of s.tasks) rows.push([`${t.id} ${t.title}`, t.role, `${t.hoursLow}–${t.hoursHigh}`]);
    if (rows.length) children.push(table(['Task', 'Role', 'Hours'], rows, [62, 20, 18]));
    for (const s of m.stories) if (s.acceptance.length) { children.push(p(s.title, { bold: true, after: 60 }), ...bullets(s.acceptance)); }
  }
  if (plan.assumptions.length) children.push(h('Assumptions'), ...bullets(plan.assumptions));
  if (plan.outOfScope.length) children.push(h('Not included'), ...bullets(plan.outOfScope));
  if (plan.openQuestions.length) children.push(h('Questions for you'), ...bullets(plan.openQuestions));
  children.push(h('Next steps'), ...bullets(['Answer the questions above.', 'We confirm scope and a fixed price.', 'Work starts with weekly progress updates.']));
  if (o.contactEmail) children.push(p(`Contact: ${o.contactEmail}`, { color: '667085' }));
  const doc = new Document({ creator: company, title: plan.title, styles: { default: { document: { run: { font: 'Calibri' } } } }, sections: [{ children }] });
  return Packer.toBuffer(doc);
}

export async function reportDocx(title: string, period: string, company: string, r: { headline: string; completed: string[]; inProgress: string[]; nextWeek: string[]; needFromClient: string[]; risks: string[] }): Promise<Buffer> {
  const children: any[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, spacing: { after: 120 }, children: [new TextRun({ text: `${title}: weekly update` })] }),
    p(`${period}${company ? ` · ${company}` : ''}`, { color: '667085' }),
    p(r.headline, { bold: true, size: 24 }),
  ];
  const sec = (name: string, items: string[]) => { if (items.length) children.push(h(name), ...bullets(items)); };
  sec('Completed this week', r.completed); sec('In progress', r.inProgress); sec('Next week', r.nextWeek); sec('What we need from you', r.needFromClient); sec('Risks', r.risks);
  return Packer.toBuffer(new Document({ creator: company || 'DevMind', title, sections: [{ children }] }));
}
