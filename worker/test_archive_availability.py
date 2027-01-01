import unittest
from unittest.mock import patch, MagicMock
from urllib.error import HTTPError, URLError
from archive_availability import ArchiveClaimWindow, archive_ready, defer_archive_error

class ArchiveAvailabilityTests(unittest.TestCase):
    def test_local_preflight_closes_connection(self):
        connection = MagicMock()
        with patch('archive_availability.socket.create_connection', return_value=connection) as connect:
            self.assertTrue(archive_ready())
        connect.assert_called_once_with(('127.0.0.1', 5001), timeout=2)
        connection.__exit__.assert_called_once()

    def test_offline_dependency_does_not_require_a_claim(self):
        with patch('archive_availability.socket.create_connection', side_effect=ConnectionRefusedError):
            self.assertFalse(archive_ready())

    def test_claim_outcomes_are_aggregated_without_an_extra_request(self):
        window = ArchiveClaimWindow()
        claimed = {"lease": "synthetic", "document": {}}
        self.assertIsNone(window.observe(None, 0))
        self.assertIsNone(window.observe(claimed, 35))
        self.assertIsNone(window.observe(None, 299))
        self.assertEqual(window.observe(claimed, 300), (2, 2))
        self.assertIsNone(window.observe(None, 301))
        self.assertEqual(window.observe(None, 600), (0, 2))

    def test_malformed_claim_response_is_not_an_empty_reply(self):
        window = ArchiveClaimWindow()
        self.assertIsNone(window.observe(None, 0))
        for bad in ({}, {"lease": "synthetic"}, "malformed"):
            self.assertIsNone(window.observe(bad, 301))
        self.assertEqual(window.observe(None, 302), (0, 2))

    def test_only_archive_transport_loss_is_deferred(self):
        error = URLError(ConnectionRefusedError())
        self.assertTrue(defer_archive_error(error, 'archive'))
        self.assertFalse(defer_archive_error(error, 'generate'))
        self.assertFalse(defer_archive_error(error, 'persist'))
        self.assertFalse(defer_archive_error(HTTPError('local', 500, '', {}, None), 'archive'))
        self.assertFalse(defer_archive_error(ValueError('bad archive response'), 'archive'))

if __name__ == '__main__': unittest.main()
