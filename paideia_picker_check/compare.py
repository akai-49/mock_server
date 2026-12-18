"""Pixel-by-pixel PNG directory comparison for visual regression screenshots.

Usage:
    python compare.py <dirA> <dirB>

Exits 0 only if both directories contain the exact same set of *.png files
and every matching pair has zero pixel differences in RGBA mode.
"""

import os
import sys

from PIL import Image, ImageChops

PNG_EXT = ".png"
COMPARE_MODE = "RGBA"
EXPECTED_ARG_COUNT = 3


# Validate CLI arguments and return the two target directory paths.
# Params: argv (list of CLI arguments, typically sys.argv).
# Returns: tuple (dir_a, dir_b).
# Side effects: exits with status 1 and prints usage/error to stderr if invalid.
def parse_args(argv):
    if len(argv) != EXPECTED_ARG_COUNT:
        print("Usage: python compare.py <dirA> <dirB>", file=sys.stderr)
        sys.exit(1)

    dir_a, dir_b = argv[1], argv[2]
    for path_arg in (dir_a, dir_b):
        if not os.path.isdir(path_arg):
            print(f"Error: directory does not exist: {path_arg}", file=sys.stderr)
            sys.exit(1)
    return dir_a, dir_b


# List sorted *.png filenames directly inside a directory.
# Params: directory (str path to directory).
# Returns: sorted set/list of PNG filenames.
# Side effects: none.
def list_png_files(directory):
    return sorted(
        name
        for name in os.listdir(directory)
        if name.lower().endswith(PNG_EXT)
        and os.path.isfile(os.path.join(directory, name))
    )


# Compare two PNG images pixel-by-pixel after converting both to RGBA.
# Params: path_a (str path to first PNG), path_b (str path to second PNG).
# Returns: tuple (is_identical: bool, reason: str).
# Side effects: opens image files on disk.
def compare_images(path_a, path_b):
    with Image.open(path_a) as raw_a, Image.open(path_b) as raw_b:
        img_a = raw_a.convert(COMPARE_MODE)
        img_b = raw_b.convert(COMPARE_MODE)
        if img_a.size != img_b.size:
            return False, f"size mismatch {img_a.size} vs {img_b.size}"
        bbox = ImageChops.difference(img_a, img_b).getbbox()
        if bbox is not None:
            return False, f"pixel diff bbox={bbox}"
        return True, ""


# Compare all PNGs in dirA and dirB, print mismatches, and exit 0 only on full match.
# Params: none.
# Returns: None (exits via sys.exit).
# Side effects: reads PNG files and prints comparison output to stdout/stderr.
def main():
    dir_a, dir_b = parse_args(sys.argv)
    files_a = set(list_png_files(dir_a))
    files_b = set(list_png_files(dir_b))
    all_files = sorted(files_a | files_b)

    if not all_files:
        print("Error: no PNG files found to compare", file=sys.stderr)
        sys.exit(1)

    diff_count = 0
    for name in all_files:
        if name not in files_b:
            print(f"MISSING in {dir_b}: {name}")
            diff_count += 1
            continue
        if name not in files_a:
            print(f"MISSING in {dir_a}: {name}")
            diff_count += 1
            continue

        path_a = os.path.join(dir_a, name)
        path_b = os.path.join(dir_b, name)
        identical, reason = compare_images(path_a, path_b)
        if not identical:
            print(f"DIFFERENT {name}: {reason}")
            diff_count += 1

    total = len(all_files)
    if diff_count == 0:
        print(f"IDENTICAL {total}/{total}")
        sys.exit(0)

    print(f"DIFFERENT {diff_count} of {total}")
    sys.exit(1)


if __name__ == "__main__":
    main()
