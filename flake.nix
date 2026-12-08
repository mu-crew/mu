{
  description = "mu: A persistent, observable crew of coding agents in tmux or Rex panes.";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      packageJson = builtins.fromJSON (builtins.readFile ./package.json);

      mu-package =
        {
          lib,
          buildNpmPackage,
          nodejs_26,
          python3,
        }:
        buildNpmPackage {
          pname = "mu";
          version = packageJson.version;

          nodejs = nodejs_26;

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./src
              ./extension
              ./skills
              ./prompts
              ./schemas
              ./examples
              ./docs/guide
              ./docs/reference
              ./docs/VOCABULARY.md
              ./docs/ARCHITECTURE.md
              ./package.json
              ./package-lock.json
              ./tsconfig.json
              ./tsup.config.ts
              ./README.md
              ./AGENTS.md
            ];
          };

          npmDepsFetcherVersion = 2;
          npmDepsHash = "sha256-FHGXkl6jO1cGRF6b2IjSubNNh4avqCBhv63l7eVn97w=";

          nativeBuildInputs = [ python3 ];

          postInstall = ''
            mkdir -p $out/share/pi
            ln -s ../../lib/node_modules/@mu-crew/mu $out/share/pi/mu
          '';

          meta = {
            description = "A persistent, observable crew of coding agents in tmux or Rex panes";
            homepage = "https://github.com/mu-crew/mu";
            license = lib.licenses.mit;
            mainProgram = "mu";
            platforms = lib.platforms.unix;
          };
        };

      inherit (nixpkgs) lib;
      systems = lib.systems.flakeExposed;
      forAllSystems = lib.genAttrs systems;
      nixpkgsFor = forAllSystems (system: nixpkgs.legacyPackages.${system});
    in
    {
      checks = forAllSystems (system: {
        inherit (self.packages.${system}) mu;
      });

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgsFor.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_26
              pkgs.git
              pkgs.tmux
              pkgs.zsh
              pkgs.sqlite
              pkgs.lsof
              pkgs.python3
            ];
          };
        }
      );

      formatter = forAllSystems (system: nixpkgsFor.${system}.nixfmt);

      packages = forAllSystems (
        system:
        let
          mu = nixpkgsFor.${system}.callPackage mu-package { };
        in
        {
          inherit mu;
          default = mu;
        }
      );

      overlays.default = final: _: {
        mu = final.callPackage mu-package { };
      };
    };
}
