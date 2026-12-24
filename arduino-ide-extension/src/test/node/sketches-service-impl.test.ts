import type { Mutable } from '@theia/core/lib/common/types';
import { FileUri } from '@theia/core/lib/common/file-uri';
import stableJsonStringify from 'fast-json-stable-stringify';
import { expect } from 'chai';
import assert from 'node:assert/strict';
import { basename, join } from 'node:path';
import {
  SketchContainer,
  SketchRef,
  SketchesError,
} from '../../common/protocol';
import {
  discoverSketches,
  toSaveSketchPermissionError,
} from '../../node/sketches-service-impl';
import { ErrnoException } from '../../node/utils/errors';

const testSketchbook = join(
  __dirname,
  '..',
  '..',
  '..',
  'src',
  'test',
  'node',
  '__test_sketchbook__'
);
const sketchFolderAsSketchbook = join(testSketchbook, 'a_sketch');
const emptySketchbook = join(testSketchbook, 'empty');

describe('discover-sketches', () => {
  it('should recursively discover all sketches in a folder', async () => {
    const actual = await discoverSketches(
      testSketchbook,
      SketchContainer.create('test')
    );
    containersDeepEquals(
      actual,
      expectedTestSketchbookContainer(
        testSketchbook,
        testSketchbookContainerTemplate
      )
    );
  });

  it('should handle when the sketchbook is a sketch folder', async () => {
    const actual = await discoverSketches(
      sketchFolderAsSketchbook,
      SketchContainer.create('foo-bar')
    );
    const name = basename(sketchFolderAsSketchbook);
    containersDeepEquals(actual, {
      children: [],
      label: 'foo-bar',
      sketches: [
        {
          name,
          uri: FileUri.create(sketchFolderAsSketchbook).toString(),
        },
      ],
    });
  });

  it('should handle empty sketchbook', async () => {
    const actual = await discoverSketches(
      emptySketchbook,
      SketchContainer.create('empty')
    );
    containersDeepEquals(actual, SketchContainer.create('empty'));
  });
});

describe('toSaveSketchPermissionError', () => {
  const destinationUri = 'file:///home/user/Arduino/my_sketch';
  const createErrnoError = (code: string, message: string): Error =>
    Object.assign(new Error(message), { code, errno: -13 });

  it('should map EACCES errors to a permission denied sketch error', () => {
    const err = createErrnoError(
      'EACCES',
      "EACCES: permission denied, mkdir '/home/user/Arduino/my_sketch'"
    );
    expect(ErrnoException.isEACCES(err)).to.be.true;
    expect(ErrnoException.isPermissionDenied(err)).to.be.true;

    const actual = toSaveSketchPermissionError(err, destinationUri);
    expect(actual).to.not.be.undefined;
    expect(SketchesError.PermissionDenied.is(actual)).to.be.true;
    if (SketchesError.PermissionDenied.is(actual)) {
      expect(actual.data).to.deep.equal({ destinationUri });
      expect(actual.message).to.contain('Controlled Folder Access');
      expect(actual.message).to.contain('my_sketch');
    }
  });

  it('should map EPERM errors to a permission denied sketch error', () => {
    const err = createErrnoError(
      'EPERM',
      "EPERM: operation not permitted, copyfile '/tmp/sketch.ino'"
    );
    expect(ErrnoException.isEPERM(err)).to.be.true;
    expect(ErrnoException.isPermissionDenied(err)).to.be.true;

    const actual = toSaveSketchPermissionError(err, destinationUri);
    expect(SketchesError.PermissionDenied.is(actual)).to.be.true;
  });

  it('should detect wrapped permission errors and permission-denied messages', () => {
    const wrapped = Object.assign(new Error('Failed to copy sketch'), {
      cause: createErrnoError('EACCES', 'EACCES: permission denied'),
    });
    expect(
      SketchesError.PermissionDenied.is(
        toSaveSketchPermissionError(wrapped, destinationUri)
      )
    ).to.be.true;

    const notFoundWithPermissionMessage = SketchesError.NotFound(
      "Can't open sketch: open /home/user/Arduino/my_sketch/my_sketch.ino: Access is denied.",
      destinationUri
    );
    expect(
      SketchesError.PermissionDenied.is(
        toSaveSketchPermissionError(
          notFoundWithPermissionMessage,
          destinationUri
        )
      )
    ).to.be.true;
  });

  it('should leave unrelated errors untouched', () => {
    const err = new Error('Something else went wrong');
    expect(ErrnoException.isPermissionDenied(err)).to.be.false;
    expect(toSaveSketchPermissionError(err, destinationUri)).to.be.undefined;
  });
});

function containersDeepEquals(
  actual: SketchContainer,
  expected: SketchContainer
) {
  const stableActual = JSON.parse(stableJsonStringify(actual));
  const stableExpected = JSON.parse(stableJsonStringify(expected));
  assert.deepStrictEqual(stableActual, stableExpected); // TODO: get rid of `fast-json-stable-stringify`
}

/**
 * A `template://` schema will be resolved against the actual `rootPath` location at runtime.
 * For example if `rootPath` is `/path/to/a/folder/` and the template URI is `template://foo/bar/My_Sketch/My_Sketch.ino`,
 * then the resolved, expected URI will be `file:///path/to/a/folder/foo/bar/My_Sketch/My_Sketch.ino`.
 * The path of a template URI must be relative.
 */
function expectedTestSketchbookContainer(
  rootPath: string,
  containerTemplate: SketchContainer,
  label?: string
): SketchContainer {
  let rootUri = FileUri.create(rootPath).toString();
  if (rootUri.charAt(rootUri.length - 1) !== '/') {
    rootUri += '/';
  }
  const adjustUri = (sketch: Mutable<SketchRef>) => {
    assert.strictEqual(sketch.uri.startsWith('template://'), true);
    assert.strictEqual(sketch.uri.startsWith('template:///'), false);
    sketch.uri = sketch.uri.replace('template://', rootUri).toString();
    return sketch;
  };
  const adjustContainer = (container: SketchContainer) => {
    container.sketches.forEach(adjustUri);
    container.children.forEach(adjustContainer);
    return <Mutable<SketchContainer>>container;
  };
  const container = adjustContainer(containerTemplate);
  if (label) {
    container.label = label;
  }
  return container;
}

const testSketchbookContainerTemplate: SketchContainer = {
  label: 'test',
  children: [
    {
      label: 'project1',
      children: [
        {
          label: 'CodeA',
          children: [],
          sketches: [
            {
              name: 'version1A',
              uri: 'template://project1/CodeA/version1A',
            },
            {
              name: 'version2A',
              uri: 'template://project1/CodeA/version2A',
            },
          ],
        },
        {
          label: 'CodeB',
          children: [],
          sketches: [
            {
              name: 'version1B',
              uri: 'template://project1/CodeB/version1B',
            },
            {
              name: 'version2B',
              uri: 'template://project1/CodeB/version2B',
            },
          ],
        },
      ],
      sketches: [],
    },
    {
      label: 'nested_4',
      children: [
        {
          label: 'nested_3',
          children: [],
          sketches: [
            {
              name: 'nested_2',
              uri: 'template://nested_4/nested_3/nested_2',
            },
          ],
        },
      ],
      sketches: [],
    },
  ],
  sketches: [
    {
      name: 'bar++',
      uri: 'template://bar%2B%2B',
    },
    {
      name: 'bar++ 2',
      uri: 'template://bar%2B%2B%202',
    },
    {
      name: 'a_sketch',
      uri: 'template://a_sketch',
    },
  ],
};
