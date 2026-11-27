// Material compartido por todos los modelos de coche: Lambert con color por vértice, donde el
// color de la instancia solo tiñe la carrocería (atributo `paint`) y los cristales, ventanas y
// letreros brillan de noche (atributo `glow` × uniforme de noche). Un único programa de shader
// para los 16 modelos (misma clave de caché).
import * as THREE from "three";
import type { EnvKit } from "../kit";

export interface CarMaterial {
  material: THREE.MeshLambertMaterial;
  /** Brillo nocturno de cristales y letreros (0 de día, 1 de noche). */
  glow: { value: number };
}

const TINT_LINE = "vColor.rgb *= instanceColor.rgb;";

export function createCarMaterial(kit: EnvKit): CarMaterial {
  const glow = { value: 0 };
  const material = kit.lambert("#FFFFFF", { vertexColors: true });
  material.onBeforeCompile = (shader) => {
    shader.uniforms["uGlow"] = glow;
    // Solo la carrocería toma el color de la instancia; el resto conserva su color fijo.
    const colorVertex = THREE.ShaderChunk.color_vertex.replace(TINT_LINE, "vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, paint );");
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float paint;\nattribute float glow;\nvarying float vGlow;")
      .replace("#include <color_vertex>", `${colorVertex}\nvGlow = glow;`);
    // Luz de cabina, ventanas y letreros: su propio color más un tono cálido, solo de noche.
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uGlow;\nvarying float vGlow;")
      .replace(
        "#include <emissivemap_fragment>",
        "#include <emissivemap_fragment>\ntotalEmissiveRadiance += ( vColor.rgb * 0.9 + vec3( 0.6, 0.42, 0.2 ) ) * ( vGlow * uGlow );",
      );
  };
  material.customProgramCacheKey = () => "city-car-voxel-v1";
  return { material, glow };
}
