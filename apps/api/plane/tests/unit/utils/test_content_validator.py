# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""APLANE-109: a page's binary body is a Yjs update, not HTML, and its words are the writer's own."""

import base64

import pytest

from plane.utils.content_validator import MAX_SIZE, validate_binary_data, validate_html_content

pytestmark = pytest.mark.unit

# Y.encodeStateAsUpdate of a document with one paragraph: "Metadata: owner, date"
METADATA_PAGE = "AQMBAAcBB2RlZmF1bHQDCXBhcmFncmFwaAcAAQAGBAABARVNZXRhZGF0YTogb3duZXIsIGRhdGUA"


def test_a_page_that_begins_with_metadata_is_valid():
    data = base64.b64decode(METADATA_PAGE)
    assert b"Metadata: owner" in data
    assert validate_binary_data(data) == (True, None)
    assert validate_binary_data(METADATA_PAGE) == (True, None)


@pytest.mark.parametrize("text", ["data: 1", "javascript: the good parts", "how <script> works", "<!doctype html>"])
def test_the_words_of_a_page_are_not_judged(text):
    assert validate_binary_data(b"\x01\x03\x01\x00" + text.encode()) == (True, None)


def test_the_size_limit_and_the_shape_checks_stay():
    assert validate_binary_data(b"x" * MAX_SIZE) == (True, None)
    assert validate_binary_data(b"x" * (MAX_SIZE + 1))[0] is False
    assert validate_binary_data(b"abc")[0] is False
    assert validate_binary_data("not base64!")[0] is False


def test_the_html_beside_it_is_still_cleaned():
    """This, and not the binary, is what is shown as HTML."""
    _, _, clean = validate_html_content('<p>a<script>x()</script><a href="javascript:x()">b</a></p><iframe></iframe>')
    assert "script" not in clean
    assert "iframe" not in clean
