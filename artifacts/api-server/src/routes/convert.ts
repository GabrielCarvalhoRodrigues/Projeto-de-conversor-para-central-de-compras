import { Router, type IRouter } from "express";
import multer from "multer";
import * as XLSX from "xlsx";
import JSZip from "jszip";
import path from "path";
import fs from "fs";
import { logger } from "../lib/logger";

const router: IRouter = Router();

const workspaceRoot = process.cwd().endsWith(path.join("artifacts", "api-server"))
  ? path.resolve(process.cwd(), "../..")
  : process.cwd();

const uploadsDir = path.resolve(workspaceRoot, "artifacts/api-server/uploads");

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const upload = multer({
  dest: uploadsDir,
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === ".xls" || ext === ".xlsx") {
      cb(null, true);
    } else {
      cb(new Error("Apenas arquivos .xls e .xlsx são aceitos."));
    }
  },
  limits: { fileSize: 20 * 1024 * 1024 },
});

function parseQuantidade(raw: string): number {
  if (!raw) return 0;
  let s = raw.trim();
  const hasComma = s.includes(",");
  const hasDot = s.includes(".");
  if (hasComma && hasDot) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (hasComma) {
    s = s.replace(",", ".");
  }
  const n = parseFloat(s);
  return isNaN(n) ? NaN : Math.round(n);
}

function findColumn(headers: string[], patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const idx = headers.findIndex((h) => pattern.test(h));
    if (idx !== -1) return idx;
  }
  return -1;
}

function extractOrderNumber(sheet: XLSX.WorkSheet): string {
  const range = XLSX.utils.decode_range(sheet["!ref"] ?? "A1:Z100");
  for (let r = range.s.r; r <= Math.min(range.e.r, 30); r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (!cell) continue;
      const val = String(cell.v ?? "");
      const numMatch = val.match(/\b(\d{10,})\b/);
      if (numMatch) return numMatch[1];
    }
  }
  return "000000000000";
}

type OutputFormat = "txt" | "demanda" | "ancora";

type SheetRow = {
  codEmpresa: string;
  refFabricante: string;
  marca: string;
  quantidade: number;
};

function parseSheet(filePath: string, format: OutputFormat = "txt"): {
  orderNumber: string;
  rows: SheetRow[];
} {
  const demanda = format === "demanda";
  const ancora = format === "ancora";
  // Âncora usa a referência do fabricante; o código da empresa é dispensável.
  const needsCod = !ancora;
  const needsRef = !demanda;
  const workbook = XLSX.readFile(filePath, { cellDates: true });
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];

  const orderNumber = extractOrderNumber(sheet);

  const rawData: unknown[][] = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    blankrows: false,
  }) as unknown[][];

  // Mesmo conteúdo, com o texto exibido na planilha: preserva zeros à
  // esquerda de códigos gravados como número formatado (ex.: 0412578).
  const textData: unknown[][] = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    blankrows: false,
    raw: false,
  }) as unknown[][];

  let headerRowIdx = -1;
  let codIdx = -1;
  let refIdx = -1;
  let qtyIdx = -1;
  let marcaIdx = -1;

  const codPatterns = [
    /^c[oó]digo\.?$/i,
    /c[oó]d(igo)?\s*(empresa|prod(uto)?|compra)/i,
    /c[oó]d\.?\s*(empresa|prod(uto)?)/i,
    /produto.*empresa/i,
    /empresa.*c[oó]d/i,
    /^c[oó]d\.?$/i,
    /\bitem\b/i,
  ];
  const refPatterns = [
    /ref(er[eê]ncia)?\s*fab(ricante)?/i,
    /fab(ricante)?\s*ref/i,
    /ref\.?\s*fab/i,
    /refer[eê]ncia/i,
    /c[oó]digo.*fab/i,
  ];
  const qtyPatterns = [
    /qtd(e)?\.?/i,
    /quant(idade)?/i,
    /\bqt\b/i,
    /\bqnt\b/i,
    /quantidade/i,
  ];

  const marcaPatterns = [/^marca\.?$/i, /\bmarca\b/i];

  for (let i = 0; i < rawData.length; i++) {
    const row = rawData[i].map((c) => String(c ?? "").trim());
    const c = findColumn(row, codPatterns);
    const r = findColumn(row, refPatterns);
    const q = findColumn(row, qtyPatterns);
    if ((c !== -1 || r !== -1) && q !== -1) {
      headerRowIdx = i;
      codIdx = c;
      refIdx = r;
      qtyIdx = q;
      marcaIdx = findColumn(row, marcaPatterns);
      break;
    }
  }

  if (
    headerRowIdx === -1 ||
    (needsCod && codIdx === -1) ||
    (needsRef && refIdx === -1) ||
    qtyIdx === -1 ||
    (ancora && marcaIdx === -1)
  ) {
    const missing: string[] = [];
    if (needsCod && codIdx === -1) missing.push("Código (empresa)");
    if (needsRef && refIdx === -1) missing.push("Referência (fabricante)");
    if (qtyIdx === -1) missing.push("Quantidade");
    if (ancora && marcaIdx === -1) missing.push("Marca");
    const detail =
      missing.length > 0 ? ` Não encontrei: ${missing.join(", ")}.` : "";
    throw new Error(
      `Colunas obrigatórias não encontradas.${detail}`
    );
  }

  const rows: SheetRow[] = [];

  for (let i = headerRowIdx + 1; i < rawData.length; i++) {
    const row = rawData[i];
    const textRow = textData[i] ?? [];
    const codEmpresa = codIdx !== -1 ? String(row[codIdx] ?? "").trim() : "";
    // Na Âncora, a referência sai como o texto da célula (mantém zeros à esquerda).
    const refFabricante = refIdx !== -1
      ? String((ancora ? textRow[refIdx] : row[refIdx]) ?? "").trim()
      : "";
    const rawQty = String(row[qtyIdx] ?? "").trim();
    const quantidade = parseQuantidade(rawQty);

    if (demanda && !codEmpresa) continue;
    if (ancora && !refFabricante) continue;
    if (!demanda && !ancora && !codEmpresa && !refFabricante) continue;
    if (isNaN(quantidade) || quantidade <= 0) continue;

    const marca = marcaIdx !== -1 ? String(textRow[marcaIdx] ?? "").trim() : "";

    rows.push({ codEmpresa, refFabricante, marca, quantidade });
  }

  if (rows.length === 0) {
    throw new Error("Planilha vazia ou sem dados válidos após o cabeçalho.");
  }

  return { orderNumber, rows };
}

router.post("/convert", upload.single("file"), async (req, res): Promise<void> => {
  const file = req.file;

  if (!file) {
    res.status(400).json({ error: "Nenhum arquivo enviado." });
    return;
  }

  try {
    req.log.info({ filename: file.originalname }, "Processing file");

    const format = req.body.format ?? "txt";
    if (format !== "txt" && format !== "demanda" && format !== "ancora") {
      throw new Error("Formato de saída inválido.");
    }
    const { orderNumber, rows } = parseSheet(file.path, format);

    const escapeCsv = (value: string) =>
      /[;"\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

    const prefixedOrder = orderNumber.startsWith("PD_")
      ? orderNumber
      : `PD_${orderNumber}`;

    if (format === "ancora") {
      // Planilha Excel com a coluna CODIGO no formato Texto ("@"), para o
      // Excel nunca tirar os zeros à esquerda das referências.
      const sheet = XLSX.utils.aoa_to_sheet([
        ["CODIGO", "QTD", "MARCA"],
        ...rows.map((r) => [r.refFabricante, r.quantidade, r.marca]),
      ]);
      for (let i = 0; i <= rows.length; i++) {
        const addr = XLSX.utils.encode_cell({ r: i, c: 0 });
        const value = i === 0 ? "CODIGO" : rows[i - 1].refFabricante;
        sheet[addr] = { t: "s", v: value, z: "@" };
      }
      sheet["!cols"] = [{ wch: 16 }, { wch: 8 }, { wch: 24 }];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, "ANCORA");
      const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.attachment(`${prefixedOrder} ANCORA.xlsx`);
      res.send(buffer);
      req.log.info({ orderNumber, rowCount: rows.length }, "Conversion successful");
      return;
    }

    if (format === "demanda") {
      const csv = [
        "Cod;Qtde;Marca;Tipo",
        ...rows.map((r) => `${escapeCsv(r.codEmpresa)};${r.quantidade};1;1`),
      ].join("\r\n") + "\r\n";
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      const originalBaseName = path.parse(file.originalname).name;
      res.attachment(`${originalBaseName} CDC.csv`);
      res.send(csv);
      return;
    }

    const txt1Name = `${prefixedOrder} CDC-WEB - COD EMPRESA.txt`;
    const txt2Name = `${prefixedOrder} CDC-WEB - REF FABRICANTE.txt`;
    const txt3Name = `${prefixedOrder} CDC-WEB - COMPLETO.txt`;

    const txt1Lines = rows.map((r) => `${r.codEmpresa};${r.quantidade};1;1`).join("\n");
    const txt2Lines = rows.map((r) => `${r.refFabricante};${r.quantidade};1;1`).join("\n");
    const txt3Lines = rows
      .map((r) => `${r.codEmpresa};${r.quantidade};${r.refFabricante}`)
      .join("\n");

    const zip = new JSZip();
    zip.file(txt1Name, txt1Lines);
    zip.file(txt2Name, txt2Lines);
    zip.file(txt3Name, txt3Lines);

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${prefixedOrder} CDC-WEB.zip"`
    );
    res.send(zipBuffer);

    req.log.info({ orderNumber, rowCount: rows.length }, "Conversion successful");
  } catch (err: unknown) {
    req.log.error({ err }, "Conversion error");
    const message = err instanceof Error ? err.message : "Erro interno na conversão.";
    if (!res.headersSent) {
      res.status(422).json({ error: message });
    }
  } finally {
    if (file?.path && fs.existsSync(file.path)) {
      fs.unlinkSync(file.path);
    }
  }
});

export default router;
