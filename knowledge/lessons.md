# Lessons

## Our published types include location-conflation's

`lib/types.ts` uses `LocationSet` from `@rapideditor/location-conflation`, so `dist/ts/` imports from it, and its `.d.ts` files load for every consumer. If they're broken, our types are broken too. location-conflation 3.0.1 used the global `GeoJSON` namespace and failed for TypeScript 7 consumers, even though publint and arethetypeswrong both passed for us. Only a scratch project with the packed tarball installed (`"types": []`, `"skipLibCheck": false`) caught it. Repeat that check after upgrading location-conflation.

## A location-conflation or country-coder upgrade can change our data

`completeFeatureCollection.json` contains shapes and areas that come straight from these packages, and no test compares it with the previous build. location-conflation 5 passed `bun run all`, but it also put coordinates with up to 18 decimals in the file. After upgrading either one, build with the old and new versions, and compare the feature ids, coordinates, areas and file size.

## TypeScript patterns

- Add `as const` to a literal array you loop over (`for (const prop of ['name', 'description'] as const)`), so each item narrows to a literal key instead of `string`.
- To test invalid input from untyped callers (e.g. `simplify(null)`), mark the line with `// @ts-expect-error -- reason` rather than casting.
