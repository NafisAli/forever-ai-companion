// PROTOTYPE (#20): browser entry. Exposes the REAL companion decoder plus the
// prototype's proposed framing/locator helpers as window.FAIN.
import { decodeGrid, parseFrame, GridUnreadableError, MAGIC } from '../../src/grid.js';
import * as P from './uplink-proto.js';

window.FAIN = { decodeGrid, parseFrame, GridUnreadableError, MAGIC, toBuffer: (u) => Buffer.from(u), ...P };
