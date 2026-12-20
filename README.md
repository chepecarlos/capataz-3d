# CapaTaz 3D

*El que manda, capa por capa.* The foreman of a 3D print farm: an [MCP](https://modelcontextprotocol.io) server that
answers **"what should this idle printer print?"**

It joins what each printer is doing ([FDM Monster](https://github.com/fdm-monster/fdm-monster)) with the catalog of
ready G-codes kept on a NAS (one folder per product), so a free printer never sits doing nothing and you see which
products still lack a G-code for a machine ("Pikachu has nothing for the MK4").

> "Lihua is free, what can it print?" · "Which products have no G-code for the MK4?" ·
> "Find the pokeball files for the U1" · "Something under 2 hours in PETG for the Core One"

**Status: stage 1, read-only.** CapaTaz never queues, starts or stops anything.

| Stage | Source | What it adds |
|---|---|---|
| 1 ✅ | FDM Monster + NAS | Idle printers, the catalog index, missing G-codes |
| 2 | Dolibarr | Stock and minimum stock per product: print what is running low first |
| 3 | Spoolman | Enough filament on the loaded spool |
| 4 | Notion | Upcoming events and orders |

Until stages 2–4 exist, Claude can cross CapaTaz's answers with the Dolibarr, Spoolman and Notion MCP servers.

## Tools

| Tool | What it does |
|---|---|
| `suggest_prints` | For each idle printer (free, empty queue): the catalog files sliced for its model, with time, grams and material. Filters: one printer, material, maximum hours |
| `search_catalog` | Catalog files by words of the name, printer model and material |
| `production_needs` | What Dolibarr says must be made (virtual stock below desired or minimum), with the catalog files and printers that fit |
| `missing_gcodes` | Products without a ready file for each printer model of the farm (or one model) |
| `refresh_catalog` | Scans the NAS and analyzes new or changed files; analyzed files are skipped |

## How the catalog is read

```
Catalogo/                      ← CATALOG_DIR (NAS, mounted read-only)
├── Pikachu/                   ← product = first folder level
│   ├── pikachu_U1_PLA.gcode
│   └── viejos/pikachu_coreone.bgcode
├── Llavero Pokeball/
│   └── pokeball_mk4.gcode
└── pedidos/                   ← skipped with CATALOG_IGNORE=pedidos
```

CapaTaz does not guess from file names: it sends each file to FDM Monster's `POST /api/v2/file-storage/analyze`,
which reads the slicer header (printer model, material, time, grams) with FDM Monster's own parsers and **stores
nothing**. The result is kept in `data/catalog-index.json`; a file is analyzed again only when it changes.
Hidden folders, Synology's `@eaDir` and `#recycle` / `#snapshot` are skipped.

### Products from print-tool projects

When a folder has a [print-tool](https://github.com/chepecarlos/print-tool) project file (`.printtool/info.md`),
that folder is the product of every print file below it (the nearest one wins). Each size or variant of a model is
then its own product, with its print-tool data:

```
4.Venta/1.Alcansilla/01.Pokebola_Alcansilla/03.Gcode/
├── 10cm/.printtool/info.md    ← "Pokebola · 10 cm", Dolibarr id 30
│   └── MK4S/pokebola10_MK4SMMU3.gcode
└── 15cm/.printtool/info.md    ← "Pokebola · 15 cm", Dolibarr id 29
    └── pokebola15_COREONE.gcode
```

From `info.md` CapaTaz reads `nombre`, `propiedad` (the size), `id_producto_dolibarr` (or `idProductoDolibarr`),
`sku`, `tipo`, `cantidad` (pieces per print) and `precio_venta`, on every refresh. It never writes them.
Files outside any project belong to the first `CATALOG_PRODUCT_DEPTH` folder levels (2 for `Category/Product`),
shown without their sorting number (`16.Navidad` → `Navidad`).

That route is in the fork [chepecarlos/fdm-monster](https://github.com/chepecarlos/fdm-monster), branch
`feat/analyze-without-storing` (to be proposed to the official FDM Monster). Without it, `refresh_catalog` says so.

To match files with printers, each printer needs its **Machine model** set in FDM Monster (a field of the fork).
"COREONE", "Prusa CORE One" and "Core One" count as the same model.

## Run it (Raspberry Pi)

1. On the Synology: *Control Panel > File Services* → enable NFS. In the catalog's shared folder, *NFS Permissions*:
   the Pi's IP, read-only.
2. On the Pi:
   ```sh
   git clone https://github.com/chepecarlos/capataz-3d && cd capataz-3d
   cp .env.example .env    # set FDM_URL, NAS_IP, NAS_CATALOG_PATH
   mkdir -p data && sudo chown 1000:1000 data
   docker compose up -d --build
   curl localhost:3010/health   # {"ok":true}
   ```
3. Add `http://localhost:3010/mcp` as an HTTP MCP server, e.g. Claude Code's `.mcp.json`:
   ```json
   { "mcpServers": { "capataz": { "type": "http", "url": "http://localhost:3010/mcp" } } }
   ```
4. Ask Claude to refresh the catalog once; after that, ask what to print.

The NFS volume is mounted by Docker itself (see `docker-compose.yml`), so nothing goes in `/etc/fstab`. If the
share is already mounted on the Pi, replace `catalog:/catalog:ro` with `/mnt/nas/Catalogo:/catalog:ro`.

### Configuration

| Variable | Default | |
|---|---|---|
| `FDM_URL` | `http://fdm-monster:4000` | FDM Monster address |
| `FDM_API_KEY` | | Only when FDM Monster has login enabled |
| `CATALOG_DIR` | `/catalog` | Catalog folder inside the container |
| `CATALOG_IGNORE` | | Folder names to skip, comma separated |
| `CATALOG_EXTENSIONS` | `.gcode,.bgcode,.3mf` | Print files to index (`.gcode,.bgcode` leaves out unsliced 3MF projects) |
| `CATALOG_PRODUCT_DEPTH` | `1` | Folder levels that make a product when no print-tool project is above a file |
| `DOLIBARR_URL` | | Dolibarr API, e.g. `http://dolibarr-app/api/index.php` (optional: stock and price) |
| `DOLIBARR_API_KEY` | | API key of a Dolibarr user with read rights on products and stock |
| `NFS_VERSION` | `4` | NFS version of the compose mount (3 if the Synology has NFSv4 off) |
| `DATA_DIR` | `/data` | Where the index is kept |
| `ANALYZE_TIMEOUT_MS` | `120000` | Time FDM Monster has to analyze one file |
| `PORT` | `3010` | MCP port, **without authentication**: keep it on localhost or the LAN |

Secrets go in `.env`, which is never committed.

## Develop

```sh
npm install
npm test     # end-to-end against a fake FDM Monster and a temporary catalog
```

## License

MIT
