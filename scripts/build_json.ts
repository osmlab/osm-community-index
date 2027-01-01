import { Glob, YAML } from 'bun';
import JSON5 from 'json5';
import jsonschema, { type Schema } from 'jsonschema';
import LocationConflation from '@rapideditor/location-conflation';
import path from 'node:path';
import stringify from 'json-stringify-pretty-compact';
import { styleText } from 'node:util';

import { resolveStrings } from '../lib/resolve_strings.ts';
import { sortObject } from '../lib/sort_object.ts';
import { simplify } from '../lib/simplify.ts';
import { getArea, getCenter } from './measure_geometry.ts';
import { roundGeometry } from './round_geometry.ts';

import geojsonSchemaJSON from '../schema/geojson.json' with { type: 'json' };
import featureSchemaJSON from '../schema/feature.json' with { type: 'json' };
import resourceSchemaJSON from '../schema/resource.json' with { type: 'json' };
import defaultsJSON from '../src/defaults.json' with { type: 'json' };

import type { OciDefaults, OciResource, OciResourceStrings, OciTranslationStrings } from '../lib/types.ts';
import type { LocationSet, LocoFeature, LocoProperties } from '@rapideditor/location-conflation';
import type * as GeoJSON from 'geojson';

/** A resolved feature with the resources that use it, as written to `completeFeatureCollection.json`. */
interface CombinedFeature extends LocoFeature {
  properties: LocoProperties & { resources: Record<string, OciResource> };
}

const withLocale = new Intl.Collator('en-US').compare;  // specify 'en-US' for stable sorting

const Validator = jsonschema.Validator;
const v = new Validator();
v.addSchema(geojsonSchemaJSON, 'http://json.schemastore.org/geojson.json');


const _tstrings: OciTranslationStrings = { _defaults: {}, _communities: {} };
let _defaults: OciDefaults = {};
let _features: GeoJSON.Feature[] = [];
let _resources: Record<string, OciResource> = {};

await buildAll();


/**
 * Orchestrates the full JSON build pipeline.
 *
 * Reads defaults, features, and resources from the source tree, writes the
 * build artifacts to `./dist/json/` (`defaults.json`, `featureCollection.json`,
 * `resources.json`, `completeFeatureCollection.json`), and emits the English
 * translation source at `./i18n/en.yaml`.
 */
async function buildAll(): Promise<void> {
  const START = '🏗   ' + styleText('yellow', 'Building json…');
  const END = '👍  ' + styleText('green', 'json built');
  console.log('');
  console.log(START);
  console.time(END);

  // Defaults
  _defaults = collectDefaults();
  await Bun.write('./dist/json/defaults.json', stringify({ defaults: sortObject(_defaults) }) + '\n');

  // Features
  _features = await collectFeatures();
  const featureCollection: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: _features };
  await Bun.write('./dist/json/featureCollection.json', stringify(featureCollection, { maxLength: 9999 }) + '\n');
  const loco = new LocationConflation(featureCollection);

  // Resources
  _resources = await collectResources(loco);
  await Bun.write('./dist/json/resources.json', stringify({ resources: sortObject(_resources) }, { maxLength: 9999 }) + '\n');

  // Generate the combined file - a FeatureCollection with everything included.
  const combined = generateCombined(loco);
  await Bun.write('./dist/json/completeFeatureCollection.json', stringify(combined) + '\n');

  // Translations
  _tstrings._defaults = sortObject(_tstrings._defaults);
  _tstrings._communities = sortObject(_tstrings._communities);
  // Workaround for https://github.com/oven-sh/bun/issues/23501 - Bun's YAML.stringify adds trailing spaces
  const yaml = YAML.stringify({ en: sortObject(_tstrings) }, null, 2).replace(/ +$/gm, '');
  await Bun.write('./i18n/en.yaml', yaml);

  console.timeEnd(END);
}


/**
 * Loads the default resource strings from `./src/defaults.json`.
 *
 * Also seeds the `_defaults` bucket of the global translation strings object
 * so these defaults are included in the generated `en.yaml`.
 *
 * @returns The loaded defaults object, keyed by resource type.
 */
function collectDefaults(): OciDefaults {
  process.stdout.write('📦  Defaults: ');

  const defaults: OciDefaults = defaultsJSON.defaults;

  Object.assign(_tstrings._defaults, defaults);

  process.stdout.write(styleText('green', '✓') + ' 1\n');
  return defaults;
}


/**
 * Gathers and validates feature files from `./features/**\/*.geojson`.
 *
 * For each file this:
 * - parses the GeoJSON (JSON5 is tolerated),
 * - unwraps single-feature `FeatureCollection`s (geojson.io produces these),
 * - checks that the result is a single `Feature` with a `Polygon` or
 *   `MultiPolygon` geometry,
 * - enforces polygon winding order and coordinate precision, and repairs the
 *   geometry if rounding makes it invalid (see {@link roundGeometry}),
 * - warns when the polygon is small enough that a circular include location
 *   would be a better fit,
 * - assigns the lowercased filename as the feature `id`,
 * - validates against `schema/feature.json`,
 * - rewrites the file on disk in canonical pretty-printed form,
 * - checks for duplicate ids across the feature tree.
 *
 * Exits the process (code 1) on any validation failure.
 *
 * @returns The validated features, sorted by id with a stable `en-US` collation.
 */
async function collectFeatures(): Promise<GeoJSON.Feature[]> {
  const features: GeoJSON.Feature[] = [];
  const seen = new Map<string, string>();   // Map<id, filepath>
  process.stdout.write('📦  Features: ');

  const glob = new Glob('./features/**/*');
  for (const filepath of glob.scanSync()) {
    if (!/\.geojson$/.test(filepath)) {
      console.error(styleText('red', `Error - file should have a .geojson extension:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    const contents = await Bun.file(filepath).text();
    let parsed: unknown;
    try {
      parsed = JSON5.parse(contents);
    } catch (jsonParseError: unknown) {
      const message = jsonParseError instanceof Error ? jsonParseError.message : String(jsonParseError);
      console.error(styleText('red', `Error - ${message} in:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    // A FeatureCollection with a single feature inside (geojson.io likes to make these).
    if (isFeatureCollection(parsed) && parsed.features.length === 1) {
      parsed = parsed.features[0];
    }
    if (!isFeature(parsed)) {
      console.error(styleText('red', 'Error - File must contain a single GeoJSON Feature in:'));
      console.error('  ' + styleText('yellow', filepath));
      process.exit(1);
    }

    // validate that the feature has a suitable geometry
    if (parsed.geometry?.type !== 'Polygon' && parsed.geometry?.type !== 'MultiPolygon') {
      console.error(styleText('red', 'Error - Feature type must be "Polygon" or "MultiPolygon" in:'));
      console.error('  ' + styleText('yellow', filepath));
      process.exit(1);
    }
    if (!parsed.geometry.coordinates) {
      console.error(styleText('red', 'Error - Feature missing coordinates in:'));
      console.error('  ' + styleText('yellow', filepath));
      process.exit(1);
    }

    // Round the coordinates, repair the geometry if needed.
    let geometry: GeoJSON.Polygon | GeoJSON.MultiPolygon;
    try {
      geometry = roundGeometry(parsed.geometry);
    } catch (geometryError: unknown) {
      const message = geometryError instanceof Error ? geometryError.message : String(geometryError);
      console.error(styleText('red', `Error - ${message} in:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    // Warn if this feature is so small it would better be represented as a circular area.
    let area = getArea(geometry) / 1e6;   // m² to km²
    area = Number(area.toFixed(2));
    if (area < 2000) {
      const [lon, lat] = getCenter(geometry).map(n => n.toFixed(4));
      console.warn('');
      console.warn(styleText('yellow', `Warning for ` + styleText('yellow', filepath) + `:`));
      console.warn(styleText('yellow', `GeoJSON feature for small area (${area} km²).  Consider circular include location instead: [${lon}, ${lat}]`));
    }

    // use the filename as the feature.id
    const id = path.basename(filepath).toLowerCase();

    // Rebuild the feature with sorted/validated properties
    const cleanFeature: GeoJSON.Feature = {
      type: 'Feature',
      id: id,
      properties: parsed.properties ?? {},
      geometry: geometry.type === 'Polygon'
        ? { type: 'Polygon', coordinates: geometry.coordinates }
        : { type: 'MultiPolygon', coordinates: geometry.coordinates }
    };

    validateFile(filepath, cleanFeature, featureSchemaJSON);
    await prettifyFile(filepath, cleanFeature, contents);

    if (seen.has(id)) {
      console.error(styleText('red', 'Error - Duplicate filenames: ') + styleText('yellow', id));
      console.error(styleText('yellow', '  ' + seen.get(id)));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }
    features.push(cleanFeature);
    seen.set(id, filepath);

    process.stdout.write(styleText('green', '✓'));
  }

  // sort features by id
  features.sort((a, b) => withLocale(String(a.id), String(b.id)));

  process.stdout.write(' ' + features.length + '\n');
  return features;
}


/**
 * Gathers and validates resource files from `./resources/**\/*.json`.
 *
 * For each file this:
 * - parses the JSON (JSON5 is tolerated) and validates it against
 *   `schema/resource.json`,
 * - resolves the `locationSet` via LocationConflation to confirm it produces a
 *   non-empty feature,
 * - extracts an `account` from well-known URL formats (see {@link convertURLs}),
 * - confirms that `name`, `description`, and `url` can be resolved from the
 *   item + defaults,
 * - derives a `communityID` slug from the `community` string (if any),
 * - rewrites the resource with a canonical property order,
 * - validates the canonical form against `schema/resource.json` again,
 * - writes the canonical form back to disk,
 * - checks for duplicate resource ids,
 * - validates any `events[].when` dates and collects `i18n=true` events into
 *   the translation strings.
 *
 * Exits the process (code 1) on any validation failure.
 *
 * @param loco - LocationConflation instance pre-loaded with the feature collection.
 * @returns A map of resource id to validated resource.
 */
async function collectResources(loco: LocationConflation): Promise<Record<string, OciResource>> {
  const resources: Record<string, OciResource> = {};
  const seen = new Map<string, string>();   // Map<id, filepath>
  process.stdout.write('📦  Resources: ');

  const glob = new Glob('./resources/**/*');
  for (const filepath of glob.scanSync()) {
    if (!/\.json$/.test(filepath)) {
      console.error(styleText('red', `Error - file should have a .json extension:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    const contents = await Bun.file(filepath).text();
    let parsed: unknown;
    try {
      parsed = JSON5.parse(contents);
    } catch (jsonParseError: unknown) {
      const message = jsonParseError instanceof Error ? jsonParseError.message : String(jsonParseError);
      console.error(styleText('red', `Error - ${message} in:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    validateFile<OciResource>(filepath, parsed, resourceSchemaJSON);
    let item: OciResource = parsed;

    // Check locationSet
    try {
      const resolved = loco.resolveLocationSet(item.locationSet);
      if (!resolved.feature.geometry.coordinates.length || !resolved.feature.properties.area) {
        throw new Error(`locationSet ${resolved.id} resolves to an empty feature.`);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(styleText('red', `Error - ${message} in:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    // Check strings
    convertURLs(item);   // first: perform trivial url conversions in-place
    let resolvedStrings;
    try {
      resolvedStrings = resolveStrings(item, _defaults);
      if (!resolvedStrings.name)         { throw new Error('Cannot resolve a value for name'); }
      if (!resolvedStrings.description)  { throw new Error('Cannot resolve a value for description'); }
      if (!resolvedStrings.url)          { throw new Error('Cannot resolve a value for url'); }

    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(styleText('red', `Error - ${message} in:`));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    // Clean and sort the properties for consistency, save them that way.
    const obj: Partial<OciResource> = { id: item.id, type: item.type };
    if (item.account)  { obj.account = item.account; }

    const objLocationSet: LocationSet = {};
    if (item.locationSet.include)  { objLocationSet.include = item.locationSet.include; }
    if (item.locationSet.exclude)  { objLocationSet.exclude = item.locationSet.exclude; }
    obj.locationSet = objLocationSet;

    if (item.languageCodes)        { obj.languageCodes = item.languageCodes.sort(withLocale); }
    if (item.order !== undefined)  { obj.order = item.order; }

    const objStrings: OciResourceStrings = {};
    obj.strings = objStrings;

    // If this item has a "community name" string, generate `communityID` and store it.
    // https://github.com/osmlab/osm-community-index/issues/616
    if (item.strings.community) {
      const communityID = simplify(item.strings.community);
      if (!communityID) {
        console.error(styleText('red', `Error - Generated empty communityID in:`));
        console.error(styleText('yellow', '  ' + filepath));
        process.exit(1);
      }
      _tstrings._communities[communityID] = item.strings.community;
      objStrings.community = item.strings.community;
      objStrings.communityID = communityID;
    }

    if (item.strings.name)                 { objStrings.name = item.strings.name; }
    if (item.strings.description)          { objStrings.description = item.strings.description; }
    if (item.strings.extendedDescription)  { objStrings.extendedDescription = item.strings.extendedDescription; }
    if (item.strings.signupUrl)            { objStrings.signupUrl = item.strings.signupUrl; }
    if (item.strings.url)                  { objStrings.url = item.strings.url; }

    if (item.contacts)  { obj.contacts = item.contacts; }
    if (item.events)    { obj.events = item.events; }

    validateFile<OciResource>(filepath, obj, resourceSchemaJSON);
    item = obj;
    await prettifyFile(filepath, item, contents);

    const itemID = item.id;
    if (seen.has(itemID)) {
      console.error(styleText('red', 'Error - Duplicate resource id: ') + styleText('yellow', itemID));
      console.error(styleText('yellow', '  ' + seen.get(itemID)));
      console.error(styleText('yellow', '  ' + filepath));
      process.exit(1);
    }

    resources[itemID] = item;
    seen.set(itemID, filepath);

    // Collect translation strings for this resource
    const translateStrings: {
      name?: string;
      description?: string;
      extendedDescription?: string;
      events?: Record<string, unknown>;
    } = {};
    if (item.strings.name)                 { translateStrings.name = item.strings.name; }
    if (item.strings.description)          { translateStrings.description = item.strings.description; }
    if (item.strings.extendedDescription)  { translateStrings.extendedDescription = item.strings.extendedDescription; }


    // Validate event dates and collect translation strings from upcoming events (where `i18n=true`)
    if (Array.isArray(item.events)) {
      const estrings: Record<string, unknown> = {};

      for (const event of item.events) {
        // check date
        const d = new Date(event.when);
        if (isNaN(d.getTime())) {
          console.error(styleText('red', 'Error - Bad date: ') + styleText('yellow', event.when));
          console.error(styleText('yellow', '  ' + filepath));
          process.exit(1);
        }

        if (!event.i18n) continue;

        if (estrings[event.id]) {
          console.error(styleText('red', 'Error - Duplicate event id: ') + styleText('yellow', event.id));
          console.error(styleText('yellow', '  ' + filepath));
          process.exit(1);
        }

        estrings[event.id] = {
          name: event.name,
          description: event.description,
          where: event.where
        };
      }

      if (Object.keys(estrings).length) {
        translateStrings.events = estrings;
      }
    }

    if (Object.keys(translateStrings).length) {
      _tstrings[itemID] = translateStrings;
    }

    process.stdout.write(styleText('green', '✓'));
  }

  process.stdout.write(' ' + seen.size + '\n');

  return resources;
}


/**
 * Extracts an `account` from a well-known URL format and mutates `item` in place.
 *
 * If `item.strings.url` matches a known pattern for `item.type`
 * (e.g. `facebook.com/<account>`, `t.me/<account>`), the captured account name
 * is moved to `item.account` and `item.strings.url` is deleted — the runtime
 * `resolveStrings()` will regenerate the URL from the account.
 *
 * No-op if there is no `url`, or if the url does not match a known pattern.
 *
 * @param item - The resource to mutate.
 */
function convertURLs(item: OciResource): void {
  const url = item.strings.url;
  if (!url) return;

  let matchUrl;

  if (item.type === 'aparat') {
    matchUrl = url.match(/(?:^|[\/.])aparat\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'bluesky') {
    matchUrl = url.match(/(?:^|[\/.])bsky\.app\/profile\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'discord') {
    matchUrl = url.match(/(?:^|[\/.])discord\.gg\/(\w+)\/?$/i);
  } else if (item.type === 'facebook') {
    matchUrl = url.match(/(?:^|[\/.])facebook\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'forum') {
    matchUrl = url.match(/(?:^|[\/.])forum\.openstreetmap\.org\/viewforum\.php\?id=(\d+)\/?$/i);
  } else if (item.type === 'github') {
    matchUrl = url.match(/(?:^|[\/.])github\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'gitlab') {
    matchUrl = url.match(/(?:^|[\/.])gitlab\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'instagram') {
    matchUrl = url.match(/(?:^|[\/.])instagram\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'irc') {
    matchUrl = url.match(/(?:^|[\/.])webchat\.oftc\.net\/\?channels=([\-A-Za-z0-9_]+)\/?$/i);
  } else if (item.type === 'linkedin') {
    matchUrl = url.match(/(?:^|[\/.])linkedin\.com\/company\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'mailinglist') {
    matchUrl = url.match(/(?:^|[\/.])lists\.openstreetmap\.org\/listinfo\/([\-A-Za-z0-9_]+)\/?$/i);
  } else if (item.type === 'meetup') {
    matchUrl = url.match(/(?:^|[\/.])meetup\.com\/([\-A-Za-z0-9_]+)\/?$/i);
  } else if (item.type === 'telegram') {
    matchUrl = url.match(/(?:^|[\/.])t\.me\/([\-A-Za-z0-9_]+)\/?$/i);
  } else if (item.type === 'threads') {
    matchUrl = url.match(/(?:^|[\/.])threads\.net\/@([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'tiktok') {
    matchUrl = url.match(/(?:^|[\/.])tiktok\.com\/@([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'twitter' || item.type === 'x') {
    matchUrl = url.match(/(?:^|[\/.])(?:twitter|x)\.com\/([\-A-Za-z0-9_.]+)\/?$/i);
  } else if (item.type === 'whatsapp') {
    matchUrl = url.match(/(?:^|[\/.])chat\.whatsapp\.com\/([\-A-Za-z0-9_]+)\/?$/i);
  } else if (item.type === 'youtube') {
    matchUrl = url.match(/(?:^|[\/.])youtube\.com\/channel\/([\-A-Za-z0-9_.]+)\/?$/i);
  }

  if (matchUrl && matchUrl[1]) {
    item.account = matchUrl[1];
    delete item.strings.url;
  }
}


/**
 * Validates `resource` against a JSON schema and exits the process on failure.
 *
 * On validation failure, prints each error (prefixed with the source file path)
 * and calls `process.exit(1)`. On success, narrows `resource` to `T`.
 *
 * @param file - Source file path, used in error messages.
 * @param resource - The parsed object to validate.
 * @param schema - The JSON schema to validate against.
 */
function validateFile<T>(file: string, resource: unknown, schema: Schema): asserts resource is T {
  const validationErrors = v.validate(resource, schema).errors;
  if (validationErrors.length) {
    console.error(styleText('red', 'Error - Schema validation:'));
    console.error(styleText('yellow', '  ' + file + ': '));
    validationErrors.forEach(error => {
      if (error.property) {
        console.error(styleText('yellow', '  ' + error.property + ' ' + error.message));
      } else {
        console.error(styleText('yellow', '  ' + String(error)));
      }
    });
    process.exit(1);
  }
}


/** Returns `true` if `value` is a plain (non-array) object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}


/** Returns `true` if `value` looks like a GeoJSON `Feature` (its geometry is checked separately). */
function isFeature(value: unknown): value is GeoJSON.Feature<GeoJSON.Geometry | null> {
  return isObject(value) && value['type'] === 'Feature';
}


/** Returns `true` if `value` looks like a GeoJSON `FeatureCollection`. */
function isFeatureCollection(value: unknown): value is GeoJSON.FeatureCollection<GeoJSON.Geometry | null> {
  return isObject(value) && value['type'] === 'FeatureCollection' && Array.isArray(value['features']);
}


/**
 * Rewrites `file` in canonical pretty-printed form if its contents differ.
 *
 * Serializes `object` via `json-stringify-pretty-compact` (maxLength 70) and
 * writes the result only when it differs from `contents`, to avoid touching
 * mtimes for already-canonical files.
 *
 * @param file - Destination file path.
 * @param object - The value to serialize.
 * @param contents - The file's current contents, for change detection.
 */
async function prettifyFile(file: string, object: unknown, contents: string): Promise<void> {
  const pretty = stringify(object, { maxLength: 70 }) + '\n';
  if (pretty !== contents) {
    await Bun.write(file, pretty);
  }
}


/**
 * Builds a combined GeoJSON `FeatureCollection` with resources embedded in
 * each feature's `properties.resources`.
 *
 * Every resource's `locationSet` is resolved to a feature; resources that
 * resolve to the same feature id are grouped onto a single output feature.
 * Each embedded resource also gets a `resolved` property populated by
 * {@link resolveStrings}, so consumers don't need the defaults table.
 *
 * Areas are rounded to 2 decimals, and the geometry of any locationSet with a
 * point-radius circle is rounded to 5 (see {@link roundGeometry}), because
 * location-conflation returns both at full precision.
 *
 * @param loco - LocationConflation instance pre-loaded with the feature collection.
 * @returns A FeatureCollection shaped like:
 * ```
 * {
 *   type: 'FeatureCollection',
 *   features: [
 *     {
 *       type: 'Feature',
 *       id: 'Q117',
 *       geometry: { … },
 *       properties: {
 *         area: 297118.3,
 *         resources: {
 *           'osm-gh-facebook': { … },
 *           'osm-gh-twitter':  { … },
 *           'talk-gh':         { … }
 *         }
 *       }
 *     },
 *     …
 *   ]
 * }
 * ```
 */
function generateCombined(loco: LocationConflation): GeoJSON.FeatureCollection {
  const keepFeatures: Record<string, CombinedFeature> = {};

  for (const [resourceID, resource] of Object.entries(_resources)) {
    const feature = loco.resolveLocationSet(resource.locationSet).feature;
    const featureID = String(feature.id);

    let keepFeature = keepFeatures[featureID];
    if (!keepFeature) {
      const clone = structuredClone(feature);
      const { include = [], exclude = [] } = resource.locationSet;
      if ([...include, ...exclude].some(Array.isArray)) {
        clone.geometry = roundGeometry(clone.geometry);
      }
      const area = Number(clone.properties.area.toFixed(2));
      keepFeature = { ...clone, properties: { ...clone.properties, area, resources: {} } };
      keepFeatures[featureID] = keepFeature;
    }

    const item = structuredClone(resource);
    item.resolved = resolveStrings(item, _defaults);

    keepFeature.properties.resources[resourceID] = item;
  }

  return { type: 'FeatureCollection', features: Object.values(keepFeatures) };
}
