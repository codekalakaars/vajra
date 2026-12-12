// Import this first: ESM evaluates imported modules before the importer's body, so an inline platform check would run only after the native addon had already loaded.

import { assertSupportedNode, assertSupportedPlatform } from './platform.js'

assertSupportedPlatform()
assertSupportedNode()
