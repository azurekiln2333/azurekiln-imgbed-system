import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { detectMotionPhoto, splitMotionPhoto } from '../motionPhoto.js'

const require = createRequire(import.meta.url)
const server = require('../../../../../../server/utils/motionPhoto.js')
const clip = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex')
function jpeg(xmp = '') {
  const payload = Buffer.from(`http://ns.adobe.com/xap/1.0/\0${xmp}`, 'latin1')
  const header = Buffer.alloc(4)
  header.writeUInt16BE(0xffe1)
  header.writeUInt16BE(payload.length + 2, 2)
  return Buffer.concat([Buffer.from([0xff, 0xd8]), header, payload, Buffer.from([0xff, 0xda, 0, 2, 0x11, 0xff, 0xd9])])
}
function legacy(movie = clip) {
  return Buffer.concat([jpeg(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${movie.length}"`), movie])
}

// These are the same vectors as server/test/motionPhoto.test.js. Compare
// algorithms directly as well as asserting behavior in motionPhoto.test.js so
// a future fix in either runtime cannot silently change the other contract.
test('browser and server motion algorithms agree on shared synthetic vectors', () => {
  const modern = jpeg(`<rdf:Description GCamera:MotionPhoto="1"><Container:Directory><rdf:Seq>
    <rdf:li><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li>
    <rdf:li><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${clip.length}" Item:Padding="0"/></rdf:li>
  </rdf:Seq></Container:Directory></rdf:Description>`)
  const padded = jpeg(`<Camera:MotionPhoto>1</Camera:MotionPhoto><Container:Directory><rdf:Seq>
    <rdf:li Item:Semantic="Primary" Item:Length="0" Item:Padding="3"/>
    <rdf:li Item:Semantic="MotionPhoto" Item:Length="${clip.length}" Item:Padding="5"/>
    <rdf:li Item:Semantic="Depth" Item:Length="7"/>
  </rdf:Seq></Container:Directory>`)
  const sefHeader = Buffer.alloc(8)
  sefHeader.writeUInt16LE(0x0a30, 2)
  sefHeader.writeUInt32LE('MotionPhoto_Data'.length, 4)
  const quicktime = Buffer.from(clip)
  quicktime.write('qt  ', 8, 'latin1')
  const malformed = jpeg('GCamera:MicroVideo="1"')
  malformed.writeUInt16BE(1, 4)
  const fixtures = [
    Buffer.concat([modern, clip]),
    Buffer.concat([padded, Buffer.alloc(3), clip, Buffer.alloc(5), Buffer.alloc(7)]),
    legacy(), legacy(quicktime),
    Buffer.concat([jpeg(`<GCamera:MotionPhoto>1</GCamera:MotionPhoto><GCamera:MicroVideoOffset>${clip.length}</GCamera:MicroVideoOffset>`), clip]),
    Buffer.concat([jpeg(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${clip.length + 6}"`), clip]),
    Buffer.concat([jpeg(), sefHeader, Buffer.from('MotionPhoto_Data'), clip, Buffer.from('SEFHdirectory'), Buffer.alloc(4), Buffer.from('SEFT')]),
    Buffer.concat([jpeg(), Buffer.from('MotionPhoto_Data'), clip, Buffer.alloc(4), Buffer.from('SEFT')]),
    jpeg(), jpeg('GCamera:MotionPhoto="1" GCamera:MicroVideoOffset="900000"'),
    legacy(Buffer.alloc(clip.length)), Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.alloc(0), Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]),
    Buffer.concat([malformed, clip]),
    Buffer.concat([jpeg(), Buffer.from(`GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${clip.length}"`), clip])
  ]
  for (const input of fixtures) {
    const bytes = new Uint8Array(input)
    assert.deepEqual(detectMotionPhoto(bytes), server.detectMotionPhoto(input))
    const browserSplit = splitMotionPhoto(bytes)
    const serverSplit = server.splitMotionPhoto(input)
    assert.equal(Boolean(browserSplit), Boolean(serverSplit))
    if (browserSplit) {
      assert.deepEqual(browserSplit.info, serverSplit.info)
      assert.deepEqual(Buffer.from(browserSplit.still), serverSplit.still)
      assert.deepEqual(Buffer.from(browserSplit.video), serverSplit.video)
    }
  }
})
