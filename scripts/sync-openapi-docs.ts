import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildOpenApiDocument } from '../src/lib/openapi.ts';

const outputPath = resolve(process.cwd(), '../docs-site/openapi-tools.json');
const document = await buildOpenApiDocument();

writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`);
process.stdout.write(`Wrote canonical OpenAPI projection to ${outputPath}.\n`);
