(function exposeEcouterPipeline(root, factory) {
  const core = root?.EcouterCore
    || (typeof require === 'function' ? require('../study-core') : null);
  const pipeline = factory(core);
  if (typeof module === 'object' && module.exports) module.exports = pipeline;
  if (root) root.EcouterStudyPipeline = pipeline;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createPipelineModule(core) {
  'use strict';

  if (!core) throw new Error('The Écouter study core must be loaded before the pipeline.');

  class StudyPipeline {
    constructor(options = {}) {
      this.localRepository = options.localRepository || null;
      this.remoteRepository = options.remoteRepository || null;
      this.mappingVersion = options.mappingVersion || core.MAPPING_ALGORITHM_VERSION;
      this.translationModelVersion = options.translationModelVersion
        || core.TRANSLATION_MODEL_VERSION;
    }

    async readLocalTranslation(id) {
      try {
        return await this.localRepository?.getTranslation?.(id) || null;
      } catch {
        return null;
      }
    }

    async writeLocalTranslation(map) {
      try {
        await this.localRepository?.putTranslation?.(map);
      } catch {
        // Local caching is an optimization, not a prerequisite for rendering.
      }
    }

    async prepare(request) {
      const metadata = {
        provider: request.provider,
        mediaId: request.mediaId,
        trackId: request.trackId,
        sourceLanguage: request.sourceLanguage,
        targetLanguage: request.targetLanguage,
      };
      const baseMap = await core.createBaseMap(request.cues, metadata, {
        ...(request.paragraphOptions || {}),
        mappingVersion: this.mappingVersion,
        timingMap: request.timingMap || null,
      });
      let paragraphs = core.applyParagraphTimingMap(request.cues, baseMap, metadata);
      const identityMap = await core.createTranslationMap(
        baseMap.id,
        request.targetLanguage,
        [],
        { modelVersion: this.translationModelVersion },
      );
      let translationMap = null;
      let translationSource = '';

      if (paragraphs.some((paragraph) => paragraph.target)) {
        translationMap = await core.createTranslationMap(
          baseMap.id,
          request.targetLanguage,
          paragraphs.map((paragraph) => paragraph.target),
          { modelVersion: this.translationModelVersion },
        );
        translationSource = request.translationSource || 'caption-track';
        await this.writeLocalTranslation(translationMap);
      } else {
        translationMap = await this.readLocalTranslation(identityMap.id);
        if (translationMap) translationSource = 'local-cache';
        if (!translationMap && request.allowRemote !== false) {
          try {
            translationMap = await this.remoteRepository?.getTranslation?.({
              baseMapId: baseMap.id,
              translationMapId: identityMap.id,
              sourceLanguage: baseMap.sourceLanguage,
              targetLanguage: request.targetLanguage,
            }) || null;
            if (translationMap) {
              translationSource = 'online-cache';
              await this.writeLocalTranslation(translationMap);
            }
          } catch {
            // Remote maps are an optimization; local study mode must still load.
          }
        }
      }

      if (translationMap) {
        paragraphs = core.applyTranslationMap(paragraphs, translationMap, request.targetLanguage);
      }

      return {
        baseMap,
        translationMapId: identityMap.id,
        translationMap,
        translationSource,
        paragraphSource: baseMap.mappingVersion.startsWith('timing-map-v')
          ? 'bundled-timing-map'
          : 'local-pipeline',
        sourceLanguage: baseMap.sourceLanguage,
        targetLanguage: core.normalizeLanguageTag(request.targetLanguage),
        paragraphs,
        request: {
          provider: request.provider,
          mediaId: request.mediaId,
          trackId: request.trackId,
          title: request.title || '',
        },
      };
    }

    async saveTranslations(study, translations, source = 'local-translator') {
      const translationMap = await core.createTranslationMap(
        study.baseMap.id,
        study.targetLanguage,
        translations,
        { modelVersion: this.translationModelVersion },
      );
      await this.writeLocalTranslation(translationMap);
      return {
        ...study,
        translationMap,
        translationSource: source,
        paragraphs: core.applyTranslationMap(
          study.paragraphs,
          translationMap,
          study.targetLanguage,
        ),
      };
    }

    async requestRemoteTranslation(study) {
      if (!this.remoteRepository?.requestTranslation) return null;
      const response = await this.remoteRepository.requestTranslation({
        baseMap: study.baseMap,
        translationMapId: study.translationMapId,
        targetLanguage: study.targetLanguage,
        translationModelVersion: this.translationModelVersion,
        media: study.request,
        paragraphs: study.paragraphs.map((paragraph, index) => ({
          paragraphId: `${study.baseMap.id}:${index}`,
          start: paragraph.start,
          end: paragraph.end,
          source: paragraph.source,
        })),
      });
      if (!response?.translationMap) return response || null;
      await this.writeLocalTranslation(response.translationMap);
      return {
        ...response,
        study: {
          ...study,
          translationMap: response.translationMap,
          translationSource: 'online-generated',
          paragraphs: core.applyTranslationMap(
            study.paragraphs,
            response.translationMap,
            study.targetLanguage,
          ),
        },
      };
    }
  }

  function createMemoryRepository() {
    const translations = new Map();
    return {
      async getTranslation(id) {
        return translations.get(id) || null;
      },
      async putTranslation(translationMap) {
        translations.set(translationMap.id, translationMap);
      },
    };
  }

  return { StudyPipeline, createMemoryRepository };
});
