import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from model_runtime import inference_slot, model_slot, ModelBusy
from local_translators import LocalTranslators

class TranslatorTests(unittest.TestCase):
    def test_independent_languages_single_resident_and_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            registry={c:{'folder':c,'sha256':c,'version':'test'} for c in ['fr','de']}
            for c in registry:(pathlib.Path(tmp)/'models'/c/'model').mkdir(parents=True)
            loaded=[];unloaded=[]
            def factory(folder, compute_type="int8"):
                loaded.append(folder.name)
                engine=SimpleNamespace(unload_model=lambda:unloaded.append(folder.name),translate_batch=lambda *a,**k:[SimpleNamespace(hypotheses=[['English 2026']])])
                return engine,SimpleNamespace(encode=lambda *a,**k:['input'],decode=lambda x:x[0])
            pool=LocalTranslators(pathlib.Path(tmp)/'models',registry,['fr','de'],factory,cache_size=2)
            self.assertIsNone(pool.translate('Hola','es'))
            self.assertEqual(pool.translate('Bonjour 2026','fr')[0],'English 2026')
            pool.translate('Hallo 2026','de')
            pool.translate('Bonjour 2026','fr')
            self.assertEqual(loaded,['fr','de']);self.assertEqual(unloaded,['fr'])
            self.assertEqual(pool.loaded[0],'de')
            with self.assertRaisesRegex(ValueError,'numbers'):pool.translate('Hallo 2025','de')
            self.assertEqual(len(pool.cache),2)
    def test_package_and_gateway_share_a_slot_and_cache_hits_do_not_need_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp)
            root = state / 'models'
            (root / 'pt' / 'model').mkdir(parents=True)
            registry = {'pt': {'folder':'pt', 'sha256':'test', 'version':'test'}}
            stages = []

            def check_gateway(stage):
                with self.assertRaises(ModelBusy):
                    with model_slot(state, 'briefing'):
                        self.fail('briefing entered while the translation model was in use')
                stages.append(stage)

            def factory(folder, compute_type):
                check_gateway('load')
                def translate(tokens, **options):
                    check_gateway('inference')
                    return [SimpleNamespace(hypotheses=[['English']])]
                tokenizer = SimpleNamespace(encode=lambda *a, **k:['input'], decode=lambda t:t[0])
                return SimpleNamespace(translate_batch=translate), tokenizer

            pool = LocalTranslators(root, registry, ['pt'], factory)
            def short_wait(directory, *, wait_seconds):
                self.assertEqual(wait_seconds, 60)
                return inference_slot(directory, wait_seconds=0.01)

            with patch('local_translators.inference_slot', side_effect=short_wait):
                with model_slot(state, 'briefing'):
                    with self.assertRaises(ModelBusy):
                        pool.translate('Ola', 'pt')
                self.assertEqual(stages, [])
                self.assertEqual(pool.translate('Ola', 'pt')[0], 'English')
                with model_slot(state, 'briefing'):
                    self.assertEqual(pool.translate('Ola', 'pt')[0], 'English')
                    self.assertIsNone(pool.translate('Bonjour', 'fr'))
            self.assertEqual(stages, ['load', 'inference'])

    def test_numbers_can_move_and_decimal_separator_can_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp)/'models'/'de'/'model').mkdir(parents=True)
            registry={'de':{'folder':'de','sha256':'d','version':'test'}}
            output=['Rate could fall by 0.25 in October 2026']
            def factory(folder, compute_type="int8"):
                return SimpleNamespace(translate_batch=lambda *a,**k:[SimpleNamespace(hypotheses=[[output[0]]])]),SimpleNamespace(encode=lambda *a,**k:['input'],decode=lambda x:x[0])
            pool=LocalTranslators(pathlib.Path(tmp)/'models',registry,['de'],factory)
            self.assertEqual(pool.translate('Oktober 2026 um 0,25','de')[0],output[0])
            output[0]='Rate could fall by 0.25 in October 2026 and 2026'
            with self.assertRaisesRegex(ValueError,'numbers'):pool.translate('2026 um 0,25','de')
            self.assertEqual(len(pool.cache),1)

    def test_truncation_not_cached_and_disabled_package_not_loaded(self):
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp)/'models'/'fr'/'model').mkdir(parents=True)
            registry={'fr':{'folder':'fr','sha256':'f','version':'test'}}
            def factory(folder, compute_type="int8"):
                return SimpleNamespace(translate_batch=lambda *a,**k:[SimpleNamespace(hypotheses=[['x']*512])]),SimpleNamespace(encode=lambda *a,**k:['input'])
            pool=LocalTranslators(pathlib.Path(tmp)/'models',registry,[],factory)
            self.assertIsNone(pool.translate('Bonjour','fr'))
            pool.enabled.add('fr')
            with self.assertRaisesRegex(ValueError,'Truncated'):pool.translate('Bonjour','fr')
            self.assertFalse(pool.cache)

if __name__=='__main__':unittest.main()
