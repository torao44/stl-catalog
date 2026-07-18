import { createExtractorFromFile } from "node-unrar-js";
import path from "path";
import fs from "fs";

async function testRar(rarPath) {
  try {
    const targetPath = path.join(process.cwd(), "temp-extract");

    const extractor = await createExtractorFromFile({
      filepath: rarPath,
      targetPath,
    });

    // ファイル一覧の確認
    const list = extractor.getFileList();
    const stlFiles = list.fileHeaders.filter(f => f.name.toLowerCase().endsWith(".stl"));
    console.log(`STLファイル数: ${stlFiles.length}`);

    // 実際に展開する
    const extracted = extractor.extract();
    for (const file of extracted.files) {
      console.log("展開完了:", file.fileHeader.name);
    }

    console.log("\n展開先フォルダ:", targetPath);
  } catch (err) {
    console.error("エラー発生:", err);
  }
}

testRar("C:\\Users\\moemo\\Desktop\\test.rar");