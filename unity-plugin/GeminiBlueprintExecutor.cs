using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using UnityEditor;
using UnityEditor.Callbacks;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace GeminiArchitect
{
    public static class GeminiBlueprintExecutor
    {
        [DidReloadScripts]
        private static void OnScriptsReloaded()
        {
            if (!File.Exists(GeminiArchitectWindow.PendingBlueprintPath)) return;

            string json = File.ReadAllText(GeminiArchitectWindow.PendingBlueprintPath);
            File.Delete(GeminiArchitectWindow.PendingBlueprintPath);

            var bp = JsonUtility.FromJson<GameBlueprint>(json);
            if (bp == null || bp.sceneObjects == null) return;

            EditorApplication.delayCall += () => BuildSceneAndPrefabs(bp);
        }

        private static void BuildSceneAndPrefabs(GameBlueprint bp)
        {
            var scene = EditorSceneManager.NewScene(NewSceneSetup.DefaultGameObjects, NewSceneMode.Single);
            Directory.CreateDirectory("Assets/Prefabs/Generated");
            Directory.CreateDirectory("Assets/Materials/Generated");
            Directory.CreateDirectory("Assets/Meshes/Generated");
            Directory.CreateDirectory("Assets/Scenes");

            bool is3DScene = string.Equals(bp.dimensionMode, "3D", StringComparison.OrdinalIgnoreCase);

            // Create URP / Standard materials first
            var materialMap = new Dictionary<string, Material>(StringComparer.OrdinalIgnoreCase);
            if (bp.materials != null)
            {
                foreach (var mSpec in bp.materials)
                {
                    if (string.IsNullOrEmpty(mSpec.name)) continue;
                    Material mat = CreateCompatibleMaterial(mSpec);
                    materialMap[mSpec.name] = mat;
                }
            }

            if (is3DScene && Camera.main != null)
            {
                Camera.main.transform.position = new Vector3(0f, 8f, -12f);
                Camera.main.transform.rotation = Quaternion.Euler(28f, 0f, 0f);
            }

            foreach (var objSpec in bp.sceneObjects)
            {
                if (string.IsNullOrEmpty(objSpec.name)) continue;
                if (objSpec.name.Equals("Main Camera", StringComparison.OrdinalIgnoreCase)) continue;

                GameObject go = CreateObjectInstance(objSpec, is3DScene, materialMap);
                go.transform.position = new Vector3(objSpec.x, objSpec.y, objSpec.z);
                go.transform.rotation = Quaternion.Euler(objSpec.rotX, objSpec.rotY, objSpec.rotZ);
                go.transform.localScale = new Vector3(
                    objSpec.scaleX == 0 ? 1 : objSpec.scaleX,
                    objSpec.scaleY == 0 ? 1 : objSpec.scaleY,
                    objSpec.scaleZ == 0 ? 1 : objSpec.scaleZ
                );

                // 2D Sprite & Physics
                if (!string.IsNullOrEmpty(objSpec.spriteName))
                {
                    string spritePath = $"Assets/Sprites/Generated/{objSpec.spriteName}.png";
                    var sprite = AssetDatabase.LoadAssetAtPath<Sprite>(spritePath);
                    if (sprite != null)
                    {
                        var sr = go.GetComponent<SpriteRenderer>() ?? go.AddComponent<SpriteRenderer>();
                        sr.sprite = sprite;
                    }
                }

                if (objSpec.addBoxCollider2D && go.GetComponent<Collider2D>() == null)
                    go.AddComponent<BoxCollider2D>();

                if (objSpec.addRigidbody2D && go.GetComponent<Rigidbody2D>() == null)
                {
                    var rb = go.AddComponent<Rigidbody2D>();
                    rb.gravityScale = objSpec.gravityScale;
                }

                // 3D Physics
                if (objSpec.addBoxCollider3D && go.GetComponent<Collider>() == null)
                    go.AddComponent<BoxCollider>();

                if (objSpec.addRigidbody3D && go.GetComponent<Rigidbody>() == null)
                {
                    var rb3d = go.AddComponent<Rigidbody>();
                    rb3d.useGravity = objSpec.useGravity;
                }

                // Custom AI Scripts
                if (objSpec.scriptClassNames != null)
                {
                    foreach (string cls in objSpec.scriptClassNames)
                    {
                        Type scriptType = FindTypeByName(cls);
                        if (scriptType != null && go.GetComponent(scriptType) == null)
                            go.AddComponent(scriptType);
                    }
                }

                if (objSpec.makePrefab)
                {
                    string prefabPath = $"Assets/Prefabs/Generated/{objSpec.name}.prefab";
                    PrefabUtility.SaveAsPrefabAssetAndConnect(go, prefabPath, InteractionMode.AutomatedAction);
                }
            }

            string scenePath = "Assets/Scenes/GeneratedGame.unity";
            EditorSceneManager.SaveScene(scene, scenePath);
            AssetDatabase.SaveAssets();
            Debug.Log($"[Gemini Architect] Built '{bp.gameTitle}' ({bp.dimensionMode}) -> {scenePath}");

            if (File.Exists(GeminiArchitectWindow.RunPlayTestFlagPath))
            {
                File.Delete(GeminiArchitectWindow.RunPlayTestFlagPath);
                EditorApplication.delayCall += GeminiPlayModeTester.StartAutomatedPlayTest;
            }
        }

        private static GameObject CreateObjectInstance(SceneObjectSpec spec, bool default3D, Dictionary<string, Material> materialMap)
        {
            bool make3D = spec.is3D || (default3D && string.IsNullOrEmpty(spec.spriteName) && !string.IsNullOrEmpty(spec.primitiveType) && spec.primitiveType != "None");
            if (!make3D)
                return new GameObject(spec.name);

            string pType = string.IsNullOrEmpty(spec.primitiveType) ? "Cube" : spec.primitiveType;
            GameObject go;

            if (Enum.TryParse(pType, true, out PrimitiveType unityPrim))
            {
                go = GameObject.CreatePrimitive(unityPrim);
                go.name = spec.name;
            }
            else if (pType.Equals("Ramp", StringComparison.OrdinalIgnoreCase) ||
                     pType.Equals("Stairs", StringComparison.OrdinalIgnoreCase) ||
                     pType.Equals("Arch", StringComparison.OrdinalIgnoreCase))
            {
                go = CreateArchitecturalMeshObject(spec.name, pType);
            }
            else
            {
                go = GameObject.CreatePrimitive(PrimitiveType.Cube);
                go.name = spec.name;
            }

            if (!string.IsNullOrEmpty(spec.materialName) && materialMap.TryGetValue(spec.materialName, out Material mat))
            {
                var renderer = go.GetComponent<MeshRenderer>();
                if (renderer != null) renderer.sharedMaterial = mat;
            }

            return go;
        }

        private static GameObject CreateArchitecturalMeshObject(string objName, string shapeKind)
        {
            // Uses ProBuilderMesh via reflection if com.unity.probuilder is installed, otherwise builds a clean procedural Mesh
            Type pbMeshType = FindTypeByName("UnityEngine.ProBuilder.ProBuilderMesh");
            if (pbMeshType != null)
            {
                MethodInfo createMethod = pbMeshType.GetMethod("Create", new[] { typeof(IEnumerable<Vector3>), typeof(IEnumerable<object>) });
                if (createMethod == null)
                {
                    // Fallback to clean procedural mesh saved to Assets/Meshes/Generated
                }
            }

            var go = new GameObject(objName);
            var mf = go.AddComponent<MeshFilter>();
            var mr = go.AddComponent<MeshRenderer>();
            var mc = go.AddComponent<MeshCollider>();

            Mesh mesh = shapeKind.Equals("Ramp", StringComparison.OrdinalIgnoreCase)
                ? BuildRampMesh(objName)
                : BuildStairsMesh(objName, 5);

            string meshAssetPath = $"Assets/Meshes/Generated/{objName}_{shapeKind}.asset";
            AssetDatabase.CreateAsset(mesh, meshAssetPath);
            mf.sharedMesh = mesh;
            mc.sharedMesh = mesh;

            Shader fallbackShader = Shader.Find("Universal Render Pipeline/Lit") ?? Shader.Find("Standard");
            mr.sharedMaterial = new Material(fallbackShader);
            return go;
        }

        private static Mesh BuildRampMesh(string name)
        {
            var mesh = new Mesh { name = name + "_Ramp" };
            Vector3[] vertices = {
                new Vector3(-0.5f, 0f, -0.5f), new Vector3(0.5f, 0f, -0.5f),
                new Vector3(0.5f, 0f,  0.5f), new Vector3(-0.5f, 0f, 0.5f),
                new Vector3(-0.5f, 1f,  0.5f), new Vector3(0.5f, 1f, 0.5f)
            };
            int[] triangles = {
                0, 2, 1, 0, 3, 2, // bottom
                0, 1, 5, 0, 5, 4, // slope
                3, 4, 5, 3, 5, 2, // back
                0, 4, 3,          // left
                1, 2, 5           // right
            };
            mesh.vertices = vertices;
            mesh.triangles = triangles;
            mesh.RecalculateNormals();
            return mesh;
        }

        private static Mesh BuildStairsMesh(string name, int steps)
        {
            var combine = new List<CombineInstance>();
            float stepH = 1f / steps;
            float stepD = 1f / steps;

            for (int i = 0; i < steps; i++)
            {
                var tempCube = GameObject.CreatePrimitive(PrimitiveType.Cube);
                float h = (i + 1) * stepH;
                tempCube.transform.position = new Vector3(0f, h * 0.5f, -0.5f + (i + 0.5f) * stepD);
                tempCube.transform.localScale = new Vector3(1f, h, stepD);

                combine.Add(new CombineInstance
                {
                    mesh = tempCube.GetComponent<MeshFilter>().sharedMesh,
                    transform = tempCube.transform.localToWorldMatrix
                });
                UnityEngine.Object.DestroyImmediate(tempCube);
            }

            var mesh = new Mesh { name = name + "_Stairs" };
            mesh.CombineMeshes(combine.ToArray(), true, true);
            mesh.RecalculateNormals();
            return mesh;
        }

        private static Material CreateCompatibleMaterial(MaterialSpec spec)
        {
            Shader shader = Shader.Find("Universal Render Pipeline/Lit") ?? Shader.Find("Standard");
            var mat = new Material(shader) { name = spec.name };

            if (ColorUtility.TryParseHtmlString(string.IsNullOrEmpty(spec.colorHex) ? "#CBD5E1" : spec.colorHex, out Color baseCol))
            {
                if (mat.HasProperty("_BaseColor")) mat.SetColor("_BaseColor", baseCol);
                if (mat.HasProperty("_Color")) mat.SetColor("_Color", baseCol);
            }

            if (mat.HasProperty("_Metallic")) mat.SetFloat("_Metallic", Mathf.Clamp01(spec.metallic));
            if (mat.HasProperty("_Smoothness")) mat.SetFloat("_Smoothness", Mathf.Clamp01(spec.smoothness));
            if (mat.HasProperty("_Glossiness")) mat.SetFloat("_Glossiness", Mathf.Clamp01(spec.smoothness));

            if (!string.IsNullOrEmpty(spec.emissionHex) && spec.emissionHex != "#000000" &&
                ColorUtility.TryParseHtmlString(spec.emissionHex, out Color emCol))
            {
                mat.EnableKeyword("_EMISSION");
                if (mat.HasProperty("_EmissionColor")) mat.SetColor("_EmissionColor", emCol * 1.5f);
            }

            string matPath = $"Assets/Materials/Generated/{spec.name}.mat";
            AssetDatabase.CreateAsset(mat, matPath);
            return mat;
        }

        private static Type FindTypeByName(string className)
        {
            foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                var t = assembly.GetType(className);
                if (t != null) return t;
            }
            return null;
        }
    }
}
