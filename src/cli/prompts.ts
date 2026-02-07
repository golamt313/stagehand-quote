import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { config } from "../config.js";
import { ProductType, QuoteRequest } from "../types.js";
import { makeRunId } from "../utils.js";

interface PromptOption<T> {
  label: string;
  value: T;
}

export async function collectQuoteRequest(): Promise<QuoteRequest> {
  const rl = createInterface({ input, output });
  try {
    output.write("\nLocal-first quote run\n");
    output.write("---------------------\n");

    const productType = await askSelect(rl, "Product", [
      { label: "Business Cards", value: "business-cards" as const },
      { label: "Postcards", value: "postcards" as const },
      { label: "Brochures", value: "brochures" as const },
      { label: "Flyers", value: "flyers" as const },
      { label: "Door Hanger", value: "door-hanger" as const },
      { label: "Calendar", value: "calendar" as const }
    ]);

    const productOptions = await collectProductOptions(rl, productType);

    const finish = await askOptionalText(rl, "Finish (optional)");
    const turnaround = await askOptionalText(rl, "Turnaround (optional)");
    const postalCode = await askOptionalText(rl, "Shipping postal code (optional)");
    const parallelizeVendors = await askYesNo(rl, "Run vendors in parallel?", false);

    return {
      runId: makeRunId(),
      requestedAtIso: new Date().toISOString(),
      productType,
      quantity: productOptions.quantity,
      size: productOptions.size,
      paperStock: productOptions.paperStock,
      colorSpec: productOptions.colorSpec,
      finish,
      turnaround,
      postalCode,
      vendors: config.defaultVendors,
      parallelizeVendors
    };
  } finally {
    rl.close();
  }
}

async function collectProductOptions(
  rl: ReturnType<typeof createInterface>,
  productType: ProductType
): Promise<Pick<QuoteRequest, "quantity" | "size" | "paperStock" | "colorSpec">> {
  if (productType === "business-cards") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "3.5 x 2", value: "3.5 x 2" },
      { label: "2 x 2", value: "2 x 2" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "80 lb Cover (9pt)", value: "80 lb Cover (9pt)" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "postcards") {
    const quantity = await askNumber(rl, "Quantity", 1000);
    const size = await askSelect(rl, "Size", [
      { label: "4 x 6", value: "4 x 6" },
      { label: "5 x 7", value: "5 x 7" },
      { label: "6 x 9", value: "6 x 9" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "80 lb Cover (9pt)", value: "80 lb Cover (9pt)" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "brochures") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "8.5 x 11", value: "8.5 x 11" },
      { label: "8.5 x 14", value: "8.5 x 14" },
      { label: "11 x 17", value: "11 x 17" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "100lb Gloss Text", value: "100lb Gloss Text" },
      { label: "100lb Matte Text", value: "100lb Matte Text" },
      { label: "80lb Gloss Text", value: "80lb Gloss Text" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "flyers") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "8.5 x 11", value: "8.5 x 11" },
      { label: "5.5 x 8.5", value: "5.5 x 8.5" },
      { label: "11 x 17", value: "11 x 17" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "100lb Gloss Text", value: "100lb Gloss Text" },
      { label: "100lb Matte Text", value: "100lb Matte Text" },
      { label: "80lb Gloss Text", value: "80lb Gloss Text" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "door-hanger") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "4.25 x 11", value: "4.25 x 11" },
      { label: "3.5 x 8.5", value: "3.5 x 8.5" },
      { label: "4 x 9", value: "4 x 9" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "100lb Cover", value: "100lb Cover" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  const quantity = await askNumber(rl, "Quantity", 100);
  const size = await askSelect(rl, "Size", [
    { label: "8.5 x 11", value: "8.5 x 11" },
    { label: "11 x 17", value: "11 x 17" },
    { label: "5.5 x 8.5", value: "5.5 x 8.5" }
  ]);
  const paperStock = await askSelect(rl, "Paper stock", [
    { label: "100lb Gloss Text", value: "100lb Gloss Text" },
    { label: "100lb Matte Text", value: "100lb Matte Text" },
    { label: "80lb Gloss Text", value: "80lb Gloss Text" }
  ]);
  const colorSpec = await askSelect(rl, "Color", [
    { label: "4/4", value: "4/4" as const },
    { label: "4/0", value: "4/0" as const }
  ]);
  return { quantity, size, paperStock, colorSpec };
}

async function askNumber(rl: ReturnType<typeof createInterface>, label: string, defaultValue: number): Promise<number> {
  while (true) {
    const answer = await rl.question(`${label} [${defaultValue}]: `);
    const value = answer.trim() === "" ? defaultValue : Number.parseInt(answer.trim(), 10);
    if (!Number.isNaN(value) && value > 0) {
      return value;
    }
    output.write("Please enter a positive whole number.\n");
  }
}

async function askSelect<T>(rl: ReturnType<typeof createInterface>, label: string, options: PromptOption<T>[]): Promise<T> {
  output.write(`${label}:\n`);
  options.forEach((option, idx) => {
    output.write(`  ${idx + 1}) ${option.label}\n`);
  });

  while (true) {
    const answer = await rl.question("Choose option number: ");
    const idx = Number.parseInt(answer.trim(), 10) - 1;
    if (!Number.isNaN(idx) && options[idx]) {
      return options[idx].value;
    }
    output.write("Invalid option. Try again.\n");
  }
}

async function askOptionalText(rl: ReturnType<typeof createInterface>, label: string): Promise<string | undefined> {
  const answer = await rl.question(`${label}: `);
  const trimmed = answer.trim();
  return trimmed ? trimmed : undefined;
}

async function askYesNo(rl: ReturnType<typeof createInterface>, label: string, defaultYes: boolean): Promise<boolean> {
  const defaultText = defaultYes ? "Y/n" : "y/N";
  const answer = await rl.question(`${label} [${defaultText}]: `);
  const trimmed = answer.trim().toLowerCase();
  if (!trimmed) {
    return defaultYes;
  }
  return trimmed === "y" || trimmed === "yes";
}
