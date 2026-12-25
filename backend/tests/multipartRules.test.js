const assert = require("node:assert/strict");
const test = require("node:test");
const {
  expectedMultipartPartSize,
  multipartPartCount,
  validateMultipartCompletion,
} = require("../src/services/multipartRules");

const partSize = 50 * 1024 * 1024;
const fileSize = partSize * 2 + 17;
const totalParts = 3;
const storedParts = [
  { PartNumber: 1, ETag: '"part-1"', Size: partSize },
  { PartNumber: 2, ETag: '"part-2"', Size: partSize },
  { PartNumber: 3, ETag: '"part-3"', Size: 17 },
];
const submittedParts = storedParts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag }));

test("computes expected multipart lengths, including the final short part", () => {
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 1), partSize);
  assert.equal(expectedMultipartPartSize(fileSize, partSize, 3), 17);
});

test("supports a 1 GiB video within the R2 part limit", () => {
  const oneGiB = 1024 ** 3;
  assert.equal(multipartPartCount(oneGiB, partSize), 21);
  assert.equal(expectedMultipartPartSize(oneGiB, partSize, 21), 24 * 1024 * 1024);
});

test("accepts the exact R2 part set and compares ETags independent of quotes", () => {
  const unquotedParts = submittedParts.map((part) => ({
    ...part,
    ETag: part.ETag.replaceAll('"', ""),
  }));
  assert.equal(
    validateMultipartCompletion(storedParts, unquotedParts, fileSize, partSize, totalParts),
    null,
  );
});

test("rejects missing, duplicate, mismatched, and incorrectly sized parts", () => {
  assert.match(
    validateMultipartCompletion(storedParts, submittedParts.slice(0, 2), fileSize, partSize, totalParts) || "",
    /present in R2 and submitted/,
  );
  assert.match(
    validateMultipartCompletion(
      storedParts,
      [submittedParts[0], submittedParts[0], submittedParts[2]],
      fileSize,
      partSize,
      totalParts,
    ) || "",
    /duplicate/,
  );
  assert.match(
    validateMultipartCompletion(
      storedParts,
      submittedParts.map((part) => part.PartNumber === 2 ? { ...part, ETag: "untrusted" } : part),
      fileSize,
      partSize,
      totalParts,
    ) || "",
    /part 2/,
  );
  assert.match(
    validateMultipartCompletion(
      storedParts.map((part) => part.PartNumber === 3 ? { ...part, Size: 16 } : part),
      submittedParts,
      fileSize,
      partSize,
      totalParts,
    ) || "",
    /part 3/,
  );
});
